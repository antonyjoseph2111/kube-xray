import type {
  AnalyzeOptions,
  Confidence,
  FlowEdge,
  FlowNode,
  LabelSelector,
  Labels,
  NamespaceResource,
  NetworkPolicyPeer,
  NetworkPolicyPort,
  PodResource,
  ResourceRef,
  ServicePort,
  Severity,
} from "./types.js";

export function resourceId(kind: string, namespace: string | undefined, name: string): string {
  return namespace ? `${kind}:${namespace}/${name}` : `${kind}:${name}`;
}

export function makeRef(kind: string, namespace: string | undefined, name: string): ResourceRef {
  return {
    id: resourceId(kind, namespace, name),
    kind,
    namespace,
    name,
  };
}

export function asLabels(value: unknown): Labels {
  if (!value || typeof value !== "object") {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function labelsToString(labels: Labels | undefined): string {
  const entries = Object.entries(labels ?? {});
  if (!entries.length) {
    return "<none>";
  }

  return entries.map(([key, value]) => `${key}=${value}`).join(", ");
}

export function selectorMatches(selector: LabelSelector | Labels | undefined, labels: Labels): boolean {
  if (!selector) {
    return true;
  }

  const normalized = "matchLabels" in selector || "matchExpressions" in selector
    ? selector as LabelSelector
    : { matchLabels: selector as Labels };

  for (const [key, value] of Object.entries(normalized.matchLabels ?? {})) {
    if (labels[key] !== value) {
      return false;
    }
  }

  for (const requirement of normalized.matchExpressions ?? []) {
    const actual = labels[requirement.key];
    switch (requirement.operator) {
      case "In":
        if (!actual || !(requirement.values ?? []).includes(actual)) {
          return false;
        }
        break;
      case "NotIn":
        if (actual && (requirement.values ?? []).includes(actual)) {
          return false;
        }
        break;
      case "Exists":
        if (!actual) {
          return false;
        }
        break;
      case "DoesNotExist":
        if (actual) {
          return false;
        }
        break;
      default:
        return false;
    }
  }

  return true;
}

export function stringifyTargetPort(servicePort: ServicePort): string {
  return servicePort.targetPort === undefined ? String(servicePort.port) : String(servicePort.targetPort);
}

export function normalizePath(path: string | undefined): string {
  if (!path || path === "") {
    return "/";
  }

  return path.startsWith("/") ? path : `/${path}`;
}

export function hostMatches(ruleHost: string | undefined, requestHost: string | undefined): boolean {
  if (!ruleHost || ruleHost === "*") {
    return true;
  }

  if (!requestHost) {
    return false;
  }

  if (ruleHost.startsWith("*.")) {
    const suffix = ruleHost.slice(1);
    return requestHost.endsWith(suffix) && requestHost !== suffix.slice(1);
  }

  return ruleHost === requestHost;
}

export function pathMatches(pathType: string, rulePath: string, requestPath: string): boolean {
  const expected = normalizePath(rulePath);
  const actual = normalizePath(requestPath);

  if (pathType === "Exact") {
    return actual === expected;
  }

  if (pathType === "Prefix") {
    if (expected === "/") {
      return true;
    }

    const normalizedExpected = expected.endsWith("/") ? expected.slice(0, -1) : expected;
    const normalizedActual = actual.endsWith("/") && actual !== "/" ? actual.slice(0, -1) : actual;

    return normalizedActual === normalizedExpected || normalizedActual.startsWith(`${normalizedExpected}/`);
  }

  return actual.startsWith(expected);
}

export function chooseBestMatch<T extends { pathType: string; path: string }>(matches: T[]): T[] {
  if (!matches.length) {
    return [];
  }

  const sorted = [...matches].sort((left, right) => {
    const pathDelta = right.path.length - left.path.length;
    if (pathDelta !== 0) {
      return pathDelta;
    }

    if (left.pathType === right.pathType) {
      return 0;
    }

    if (left.pathType === "Exact") {
      return -1;
    }

    if (right.pathType === "Exact") {
      return 1;
    }

    if (left.pathType === "Prefix") {
      return -1;
    }

    if (right.pathType === "Prefix") {
      return 1;
    }

    return 0;
  });

  const winner = sorted[0];
  return sorted.filter((match) => match.path.length === winner.path.length && match.pathType === winner.pathType);
}

export function summarizePodReadiness(pod: PodResource): string {
  if (pod.ready) {
    return "Ready";
  }

  const reason = pod.readyReason ? ` (${pod.readyReason})` : "";
  const message = pod.readyMessage ? `: ${pod.readyMessage}` : "";
  return `NotReady${reason}${message}`;
}

export function parseRef(input: string | undefined, defaultNamespace?: string): ResourceRef | undefined {
  if (!input) {
    return undefined;
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return undefined;
  }

  const parts = trimmed.split("/");
  if (parts.length === 2) {
    return makeRef("Unknown", parts[0], parts[1]);
  }

  return makeRef("Unknown", defaultNamespace, parts[0]);
}

export function scoreLabelSimilarity(selector: Labels, podLabels: Labels): number {
  const selectorEntries = Object.entries(selector);
  if (!selectorEntries.length) {
    return Object.keys(podLabels).length ? 1 : 0;
  }

  return selectorEntries.reduce((score, [key, value]) => {
    if (!(key in podLabels)) {
      return score;
    }

    if (podLabels[key] === value) {
      return score + 3;
    }

    return score + 1;
  }, 0);
}

export function suggestSelector(selector: Labels, pods: PodResource[]): Labels | undefined {
  const best = [...pods]
    .map((pod) => ({ pod, score: scoreLabelSimilarity(selector, pod.labels) }))
    .sort((left, right) => right.score - left.score)[0];

  if (!best || best.score === 0) {
    return undefined;
  }

  const selectorKeys = Object.keys(selector);
  const alignedSuggestion = Object.fromEntries(
    selectorKeys
      .map((key) => [key, best.pod.labels[key]])
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );

  if (Object.keys(alignedSuggestion).length > 0) {
    return alignedSuggestion;
  }

  const canonicalKey = ["app", "app.kubernetes.io/name", "component", "tier"]
    .find((key) => typeof best.pod.labels[key] === "string");
  if (canonicalKey) {
    return { [canonicalKey]: best.pod.labels[canonicalKey] };
  }

  const firstEntry = Object.entries(best.pod.labels)[0];
  const suggestion = firstEntry ? { [firstEntry[0]]: firstEntry[1] } : {};

  return Object.keys(suggestion).length ? suggestion : best.pod.labels;
}

export function formatRef(ref: ResourceRef): string {
  return ref.namespace ? `${ref.kind} ${ref.namespace}/${ref.name}` : `${ref.kind} ${ref.name}`;
}

export function mergeUnique<T>(items: T[], keyFn: (item: T) => string): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];

  for (const item of items) {
    const key = keyFn(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }

  return merged;
}

export function isIngressPolicy(policyTypes: string[], hasIngressRules: boolean): boolean {
  if (policyTypes.includes("Ingress")) {
    return true;
  }

  return policyTypes.length === 0 ? true : hasIngressRules;
}

export function isEgressPolicy(policyTypes: string[], hasEgressRules: boolean): boolean {
  if (policyTypes.includes("Egress")) {
    return true;
  }

  return policyTypes.length === 0 ? hasEgressRules : false;
}

export function portMatches(policyPort: NetworkPolicyPort, port: number, protocol = "TCP"): boolean {
  const expectedProtocol = policyPort.protocol ?? "TCP";
  if (expectedProtocol !== protocol) {
    return false;
  }

  if (policyPort.port === undefined) {
    return true;
  }

  if (typeof policyPort.port === "number") {
    if (policyPort.endPort !== undefined) {
      return port >= policyPort.port && port <= policyPort.endPort;
    }

    return port === policyPort.port;
  }

  return false;
}

export function rulePortsAllow(ports: NetworkPolicyPort[] | undefined, port: number, protocol = "TCP"): boolean {
  if (ports === undefined) {
    return true;
  }

  if (ports.length === 0) {
    return false;
  }

  return ports.some((policyPort) => portMatches(policyPort, port, protocol));
}

export function peerMatchesPod(
  peer: NetworkPolicyPeer,
  sourcePod: PodResource,
  sourceNamespace: NamespaceResource | undefined,
  policyNamespace: string,
): boolean {
  if (peer.ipBlock) {
    return false;
  }

  if (!peer.namespaceSelector && !peer.podSelector) {
    return true;
  }

  if (!peer.namespaceSelector && peer.podSelector) {
    if (sourcePod.namespace !== policyNamespace) {
      return false;
    }

    return selectorMatches(peer.podSelector, sourcePod.labels);
  }

  if (peer.namespaceSelector && !selectorMatches(peer.namespaceSelector, sourceNamespace?.labels ?? {})) {
    return false;
  }

  if (peer.podSelector && !selectorMatches(peer.podSelector, sourcePod.labels)) {
    return false;
  }

  return true;
}

export function addNode(nodes: Map<string, FlowNode>, node: FlowNode): void {
  const existing = nodes.get(node.id);
  if (!existing) {
    nodes.set(node.id, node);
    return;
  }

  if (priorityForStatus(node.status) > priorityForStatus(existing.status)) {
    nodes.set(node.id, node);
  }
}

export function addEdge(edges: Map<string, FlowEdge>, edge: FlowEdge): void {
  const existing = edges.get(edge.id);
  if (!existing) {
    edges.set(edge.id, edge);
    return;
  }

  if (priorityForStatus(edge.status) > priorityForStatus(existing.status)) {
    edges.set(edge.id, edge);
  }
}

export function priorityForStatus(status: "ok" | "warning" | "broken"): number {
  switch (status) {
    case "broken":
      return 3;
    case "warning":
      return 2;
    default:
      return 1;
  }
}

export function issuePriority(severity: Severity, confidence: Confidence): number {
  const severityWeight = severity === "critical" ? 100 : severity === "warning" ? 50 : 10;
  const confidenceWeight = confidence === "high" ? 3 : confidence === "medium" ? 2 : 1;
  return severityWeight + confidenceWeight;
}

export function parseLabelsArgument(input: string | undefined): Labels | undefined {
  if (!input) {
    return undefined;
  }

  const entries = input
    .split(",")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => segment.split("="))
    .filter((parts): parts is [string, string] => parts.length === 2 && parts[0].length > 0 && parts[1].length > 0);

  if (!entries.length) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

export function resolveOptionsNamespace(options: AnalyzeOptions): string | undefined {
  return options.namespace?.trim() || undefined;
}
