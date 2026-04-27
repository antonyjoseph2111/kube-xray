import type {
  AnalysisResult,
  AnalyzeOptions,
  AnalyzedFlow,
  ClusterModel,
  Confidence,
  EndpointAddress,
  EndpointPort,
  FlowEdge,
  FlowNode,
  GraphModel,
  IngressBackendRef,
  IngressResource,
  Issue,
  NamespaceResource,
  NetworkPolicyResource,
  PodContainer,
  PodContainerPort,
  PodResource,
  ResourceRef,
  ServicePort,
  ServiceResource,
  Severity,
} from "./types.js";
import {
  addEdge,
  addNode,
  chooseBestMatch,
  formatRef,
  hostMatches,
  isEgressPolicy,
  isIngressPolicy,
  issuePriority,
  labelsToString,
  makeRef,
  mergeUnique,
  normalizePath,
  pathMatches,
  peerMatchesPod,
  resolveOptionsNamespace,
  rulePortsAllow,
  selectorMatches,
  stringifyTargetPort,
  suggestSelector,
  summarizePodReadiness,
} from "./utils.js";

interface FlowContext {
  issues: Issue[];
  nodes: FlowNode[];
  edges: FlowEdge[];
}

interface MatchedRoute {
  ingress: IngressResource;
  rule: IngressBackendRef;
}

interface NetworkSource {
  kind: "pod" | "controller";
  pod: PodResource;
  namespace: NamespaceResource | undefined;
}

interface ServiceEndpointState {
  hasPublishedData: boolean;
  readyAddresses: EndpointAddress[];
  notReadyAddresses: EndpointAddress[];
  ports: EndpointPort[];
}

interface ResolvedBackendMatch {
  pod: PodResource;
  portNumber: number;
  portName?: string;
  source: "pod-spec" | "published-endpoint";
}

const CONTROLLER_LABEL_HINTS = [
  "app.kubernetes.io/component",
  "app.kubernetes.io/name",
  "app",
];

export function analyzeCluster(cluster: ClusterModel, options: AnalyzeOptions = {}): AnalysisResult {
  const flows: AnalyzedFlow[] = [];
  const issueMap = new Map<string, Issue>();
  const nodeMap = new Map<string, FlowNode>();
  const edgeMap = new Map<string, FlowEdge>();

  const routes = resolveIngressRoutes(cluster, options);
  if (routes.length > 0) {
    for (const route of routes) {
      const flow = analyzeIngressFlow(cluster, route.ingress, route.rule, options);
      flows.push(flow);
      for (const issue of flow.issues) {
        pushIssue(issueMap, issue);
      }
      for (const node of flow.chain) {
        addNode(nodeMap, node);
      }
      for (const edge of extractFlowEdges(flow)) {
        addEdge(edgeMap, edge);
      }
    }
  } else if (options.host || options.path || options.ingress) {
    const unmatched = analyzeUnmatchedRequest(cluster, options);
    flows.push(unmatched);
    for (const issue of unmatched.issues) {
      pushIssue(issueMap, issue);
    }
    for (const node of unmatched.chain) {
      addNode(nodeMap, node);
    }
    for (const edge of extractFlowEdges(unmatched)) {
      addEdge(edgeMap, edge);
    }
  } else {
    for (const service of resolveServices(cluster, options)) {
      for (const port of service.ports.length > 0 ? service.ports : [{ port: 0 }]) {
        const flow = analyzeServiceFlow(cluster, service, port.port, options);
        flows.push(flow);
        for (const issue of flow.issues) {
          pushIssue(issueMap, issue);
        }
        for (const node of flow.chain) {
          addNode(nodeMap, node);
        }
        for (const edge of extractFlowEdges(flow)) {
          addEdge(edgeMap, edge);
        }
      }
    }
  }

  for (const issue of analyzeDnsRisks(cluster)) {
    pushIssue(issueMap, issue);
  }

  const issues = [...issueMap.values()].sort((left, right) => issuePriority(right.severity, right.confidence) - issuePriority(left.severity, left.confidence));
  const graph: GraphModel = {
    nodes: [...nodeMap.values()].sort((left, right) => left.id.localeCompare(right.id)),
    edges: [...edgeMap.values()].sort((left, right) => left.id.localeCompare(right.id)),
  };

  return {
    summary: {
      resources: {
        namespaces: cluster.namespaces.length,
        pods: cluster.pods.length,
        services: cluster.services.length,
        ingresses: cluster.ingresses.length,
        endpoints: cluster.endpoints.length + cluster.endpointSlices.length,
        networkPolicies: cluster.networkPolicies.length,
      },
      flowsAnalyzed: flows.length,
      brokenFlows: flows.filter((flow) => flow.status === "broken").length,
      warningFlows: flows.filter((flow) => flow.status === "warning").length,
      issueCount: issues.length,
    },
    flows,
    issues,
    graph,
  };
}

function resolveIngressRoutes(cluster: ClusterModel, options: AnalyzeOptions): MatchedRoute[] {
  const namespace = resolveOptionsNamespace(options);
  const targetIngress = options.ingress?.trim();
  const requestPath = normalizePath(options.path);

  let ingresses = cluster.ingresses;
  if (namespace) {
    ingresses = ingresses.filter((ingress) => ingress.namespace === namespace);
  }

  if (targetIngress) {
    ingresses = ingresses.filter((ingress) => ingress.name === targetIngress || `${ingress.namespace}/${ingress.name}` === targetIngress);
  }

  if (options.host || options.path) {
    const matches: MatchedRoute[] = [];
    for (const ingress of ingresses) {
      for (const rule of ingress.rules) {
        if (hostMatches(rule.host, options.host) && pathMatches(rule.pathType, rule.path, requestPath)) {
          matches.push({ ingress, rule });
        }
      }
    }

    const bestMatches = chooseBestMatch(matches.map((match) => match.rule)).map((rule) => matches.find((match) => match.rule === rule)!);
    return mergeUnique(bestMatches, (match) => `${match.ingress.id}:${match.rule.host ?? "*"}:${match.rule.path}:${String(match.rule.servicePort)}`);
  }

  return ingresses.flatMap((ingress) => ingress.rules.map((rule) => ({ ingress, rule })));
}

function resolveServices(cluster: ClusterModel, options: AnalyzeOptions): ServiceResource[] {
  const namespace = resolveOptionsNamespace(options);
  const targetService = options.service?.trim();
  return cluster.services.filter((service) => {
    if (namespace && service.namespace !== namespace) {
      return false;
    }

    if (targetService && service.name !== targetService && `${service.namespace}/${service.name}` !== targetService) {
      return false;
    }

    return true;
  });
}

function analyzeIngressFlow(
  cluster: ClusterModel,
  ingress: IngressResource,
  rule: IngressBackendRef,
  options: AnalyzeOptions,
): AnalyzedFlow {
  const flowId = `flow:${ingress.namespace}/${ingress.name}:${rule.host ?? "*"}:${normalizePath(rule.path)}`;
  const context: FlowContext = {
    issues: [],
    nodes: [],
    edges: [],
  };

  const userNode = flowNode("user", "User", "External", "ok");
  const ingressNode = flowNode(ingress.id, `${ingress.namespace}/${ingress.name}`, "Ingress", "ok", ingress);

  context.nodes.push(userNode, ingressNode);
  context.edges.push(flowEdge(`${flowId}:user->ingress`, userNode.id, ingressNode.id, routeLabel(rule), "ok"));

  const service = rule.serviceName
    ? cluster.servicesByKey.get(`Service:${ingress.namespace}/${rule.serviceName}`)
    : undefined;

  if (!service) {
    const brokenNode = flowNode(`service:${ingress.namespace}/${rule.serviceName ?? "missing"}`, rule.serviceName ?? "<missing>", "Service", "broken", rule.serviceName ? makeRef("Service", ingress.namespace, rule.serviceName) : undefined);
    context.nodes.push(brokenNode);
    context.edges.push(flowEdge(`${flowId}:ingress->service`, ingressNode.id, brokenNode.id, serviceEdgeLabel(rule.servicePort), "broken", "Ingress backend Service not found"));
    context.issues.push(issue({
      id: `${flowId}:missing-service`,
      flowId,
      severity: "critical",
      confidence: "high",
      category: "ingress",
      title: `Ingress ${ingress.namespace}/${ingress.name} points to a missing Service`,
      broken: `Ingress backend references Service '${rule.serviceName ?? "<missing>"}' but no Service with that name exists in namespace '${ingress.namespace}'.`,
      why: "The request can enter the Ingress, but the routing chain stops immediately because the backend Service is missing.",
      where: `${formatRef(ingress)} -> Service ${ingress.namespace}/${rule.serviceName ?? "<missing>"}`,
      fix: `Create Service '${rule.serviceName ?? "<missing>"}' in namespace '${ingress.namespace}', or update the Ingress backend to the correct Service name.`,
      evidence: [
        `Matched rule: host='${rule.host ?? "*"}' path='${normalizePath(rule.path)}'`,
      ],
      resources: [ingress],
    }));

    return finalizeFlow(flowId, ingressFlowDescription(rule, ingress), context);
  }

  const serviceNode = flowNode(service.id, `${service.namespace}/${service.name}`, "Service", "ok", service);
  context.nodes.push(serviceNode);
  context.edges.push(flowEdge(`${flowId}:ingress->service`, ingressNode.id, serviceNode.id, serviceEdgeLabel(rule.servicePort), "ok"));

  const servicePort = resolveServicePort(service, rule.servicePort);
  if (!servicePort) {
    markNode(serviceNode, "broken");
    markEdge(context.edges, `${flowId}:ingress->service`, "broken", "Ingress references a Service port that does not exist");
    context.issues.push(issue({
      id: `${flowId}:missing-service-port`,
      flowId,
      severity: "critical",
      confidence: "high",
      category: "ingress",
      title: `Ingress ${ingress.namespace}/${ingress.name} references a Service port that does not exist`,
      broken: `Service '${service.name}' does not expose port '${String(rule.servicePort ?? "<missing>")}' required by the Ingress rule.`,
      why: "Ingress routing depends on a concrete Service port. If that port is absent, requests match the Ingress but cannot be forwarded to the Service backend.",
      where: `${formatRef(ingress)} -> ${formatRef(service)}`,
      fix: `Expose port '${String(rule.servicePort ?? "<missing>")}' on Service '${service.name}', or update the Ingress backend to one of the existing Service ports: ${service.ports.map((port) => port.port).join(", ") || "<none>"}.`,
      evidence: [
        `Service ports: ${service.ports.map((port) => `${port.name ?? "<unnamed>"}=${port.port}`).join(", ") || "<none>"}`,
      ],
      resources: [ingress, service],
    }));

    return finalizeFlow(flowId, ingressFlowDescription(rule, ingress), context);
  }

  analyzeServiceBackend(cluster, {
    flowId,
    context,
    service,
    servicePort,
    sourceDescription: formatRef(ingress),
    sourceNodeId: serviceNode.id,
    sourceType: "ingress",
    sourcePods: detectIngressSources(cluster, ingress, options),
  });

  return finalizeFlow(flowId, ingressFlowDescription(rule, ingress), context, {
    type: "ingress",
    host: rule.host,
    path: rule.path,
    ingress,
    service,
  });
}

function analyzeServiceFlow(
  cluster: ClusterModel,
  service: ServiceResource,
  requestedPort: number,
  options: AnalyzeOptions,
): AnalyzedFlow {
  const flowId = `flow:service:${service.namespace}/${service.name}:${requestedPort}`;
  const context: FlowContext = {
    issues: [],
    nodes: [],
    edges: [],
  };

  const clientNode = flowNode("client", "Client", "Internal", "ok");
  const serviceNode = flowNode(service.id, `${service.namespace}/${service.name}`, "Service", "ok", service);
  context.nodes.push(clientNode, serviceNode);
  context.edges.push(flowEdge(`${flowId}:client->service`, clientNode.id, serviceNode.id, requestedPort ? String(requestedPort) : undefined, "ok"));

  const servicePort = requestedPort ? resolveServicePort(service, requestedPort) : service.ports[0];
  if (!servicePort && service.ports.length > 0) {
    markNode(serviceNode, "broken");
    markEdge(context.edges, `${flowId}:client->service`, "broken", "Requested Service port is not exposed");
    context.issues.push(issue({
      id: `${flowId}:missing-service-port`,
      flowId,
      severity: "critical",
      confidence: "high",
      category: "service",
      title: `Service ${service.namespace}/${service.name} does not expose port ${requestedPort}`,
      broken: `The analyzed request targets Service port '${requestedPort}', but the Service exposes: ${service.ports.map((port) => port.port).join(", ") || "<none>"}.`,
      why: "The request chain reaches the Service, but there is no matching Service port to forward the connection.",
      where: `Client -> ${formatRef(service)}`,
      fix: `Expose port '${requestedPort}' on Service '${service.name}', or send traffic to one of the declared Service ports.`,
      evidence: [
        `Declared Service ports: ${service.ports.map((port) => `${port.name ?? "<unnamed>"}=${port.port}`).join(", ") || "<none>"}`,
      ],
      resources: [service],
    }));

    return finalizeFlow(flowId, `Service ${service.namespace}/${service.name}:${requestedPort}`, context, {
      type: "service",
      service,
    });
  }

  analyzeServiceBackend(cluster, {
    flowId,
    context,
    service,
    servicePort: servicePort ?? { port: requestedPort },
    sourceDescription: "Client",
    sourceNodeId: serviceNode.id,
    sourceType: "service",
    sourcePods: detectExplicitSources(cluster, options),
  });

  return finalizeFlow(flowId, `Service ${service.namespace}/${service.name}:${requestedPort || servicePort?.port || 0}`, context, {
    type: "service",
    service,
  });
}

function analyzeUnmatchedRequest(cluster: ClusterModel, options: AnalyzeOptions): AnalyzedFlow {
  const flowId = `flow:request:${options.host ?? "*"}:${normalizePath(options.path)}`;
  const context: FlowContext = {
    issues: [],
    nodes: [],
    edges: [],
  };

  const userNode = flowNode("user", "User", "External", "ok");
  const requestNode = flowNode(flowId, `${options.host ?? "*"}${normalizePath(options.path)}`, "Request", "broken");
  context.nodes.push(userNode, requestNode);
  context.edges.push(flowEdge(`${flowId}:user->request`, userNode.id, requestNode.id, undefined, "broken", "No Ingress rule matches this host/path"));

  const candidateHosts = mergeUnique(
    cluster.ingresses.flatMap((ingress) => ingress.rules.map((rule) => rule.host).filter((host): host is string => Boolean(host))),
    (host) => host,
  );
  const hostMatchesOnly = cluster.ingresses.flatMap((ingress) => ingress.rules.filter((rule) => hostMatches(rule.host, options.host)));

  let why = "No Ingress rule in the loaded cluster state matches the requested host and path.";
  let fix = "Create or update an Ingress rule so that the requested host/path maps to the intended backend Service.";
  const evidence: string[] = [];

  if (hostMatchesOnly.length > 0) {
    why = `Ingress rules exist for host '${options.host ?? "*"}', but none match path '${normalizePath(options.path)}'.`;
    fix = `Add a matching path rule for '${normalizePath(options.path)}', or send traffic to one of the existing paths: ${hostMatchesOnly.map((rule) => normalizePath(rule.path)).join(", ")}.`;
    evidence.push(`Known paths for host '${options.host ?? "*"}': ${hostMatchesOnly.map((rule) => normalizePath(rule.path)).join(", ")}`);
  } else if (candidateHosts.length > 0) {
    evidence.push(`Known Ingress hosts: ${candidateHosts.join(", ")}`);
  }

  context.issues.push(issue({
    id: `${flowId}:no-ingress-match`,
    flowId,
    severity: "critical",
    confidence: "high",
    category: "ingress",
    title: "No Ingress rule matches the requested host/path",
    broken: `The request '${options.host ?? "*"}${normalizePath(options.path)}' does not match any analyzed Ingress rule.`,
    why,
    where: `User -> Ingress lookup for '${options.host ?? "*"}${normalizePath(options.path)}'`,
    fix,
    evidence,
    resources: [],
  }));

  return finalizeFlow(flowId, `Request ${options.host ?? "*"}${normalizePath(options.path)}`, context, {
    type: "request",
    host: options.host,
    path: options.path,
  });
}

function analyzeServiceBackend(
  cluster: ClusterModel,
  params: {
    flowId: string;
    context: FlowContext;
    service: ServiceResource;
    servicePort: ServicePort;
    sourceDescription: string;
    sourceNodeId: string;
    sourceType: "ingress" | "service";
    sourcePods: NetworkSource[] | undefined;
  },
): void {
  const { flowId, context, service, servicePort, sourceDescription, sourcePods } = params;

  const selectedPods = service.hasSelector
    ? (cluster.podsByNamespace.get(service.namespace ?? "default") ?? []).filter((pod) => selectorMatches(service.selector, pod.labels))
    : [];
  const readyPods = selectedPods.filter((pod) => pod.ready);
  const publishedEndpoints = resolveServiceEndpointState(cluster, service);
  const inferredBackends = resolvePodTargetPort(readyPods, servicePort).matches.map((match) => ({
    pod: match.pod,
    portNumber: match.port.port,
    portName: match.port.name,
    source: "pod-spec" as const,
  }));
  const publishedBackends = resolvePublishedBackendMatches(cluster, publishedEndpoints);
  const resolvedBackends = publishedBackends.length > 0 ? publishedBackends : inferredBackends;

  if (service.hasSelector && selectedPods.length === 0 && publishedEndpoints.readyAddresses.length === 0) {
    markNodeById(context.nodes, service.id, "broken");
    context.issues.push(buildSelectorMismatchIssue(flowId, service, cluster));
    return;
  }

  if (!service.hasSelector && publishedEndpoints.readyAddresses.length === 0) {
    markNodeById(context.nodes, service.id, "broken");
    context.issues.push(issue({
      id: `${flowId}:service-without-endpoints`,
      flowId,
      severity: "critical",
      confidence: "high",
      category: "service",
      title: `Service ${service.namespace}/${service.name} has no endpoints`,
      broken: `Service '${service.name}' has no selector and no EndpointSlice/Endpoints objects that define actual backends.`,
      why: "Selectorless Services only work when endpoints are defined manually. Without them, DNS resolves but traffic has nowhere to go.",
      where: `${sourceDescription} -> ${formatRef(service)} -> Endpoints`,
      fix: `Create EndpointSlice or Endpoints objects for Service '${service.name}', or add a selector so Kubernetes can discover Pods automatically.`,
      evidence: [
        `Service type: ${service.type ?? "ClusterIP"}`,
      ],
      resources: [service],
    }));
    return;
  }

  if (service.hasSelector) {
    if (readyPods.length === 0) {
      markNodeById(context.nodes, service.id, "broken");
      for (const pod of selectedPods) {
        context.nodes.push(flowNode(pod.id, `${pod.namespace}/${pod.name}`, "Pod", "broken", pod));
        context.edges.push(flowEdge(`${flowId}:service->pod:${pod.id}`, service.id, pod.id, labelsToString(service.selector), "broken", "Matched Pod is not Ready"));
      }

      context.issues.push(buildPodReadinessIssue(flowId, service, selectedPods, sourceDescription));
      return;
    }

    if (resolvedBackends.length === 0) {
      markNodeById(context.nodes, service.id, "warning");
      const representativePod = readyPods[0];
      context.nodes.push(flowNode(representativePod.id, `${representativePod.namespace}/${representativePod.name}`, "Pod", "warning", representativePod));
      context.edges.push(flowEdge(`${flowId}:service->pod:${representativePod.id}`, service.id, representativePod.id, stringifyTargetPort(servicePort), "warning", "Service targetPort does not line up with declared container ports"));
      context.issues.push(buildPortMismatchIssue(flowId, service, servicePort, readyPods, sourceDescription));
      return;
    }

    if (publishedEndpoints.hasPublishedData && publishedEndpoints.readyAddresses.length === 0) {
      markNodeById(context.nodes, service.id, "broken");
      context.issues.push(buildPublishedEndpointsMissingIssue(
        flowId,
        service,
        readyPods,
        publishedEndpoints,
        sourceDescription,
      ));
      return;
    }

    for (const match of resolvedBackends) {
      const podNode = flowNode(match.pod.id, `${match.pod.namespace}/${match.pod.name}`, "Pod", "ok", match.pod);
      const portNode = flowNode(`${match.pod.id}#${match.portNumber}`, `${match.portNumber}${match.portName ? ` (${match.portName})` : ""}`, "ContainerPort", "ok", match.pod);
      context.nodes.push(podNode, portNode);
      context.edges.push(flowEdge(`${flowId}:service->pod:${match.pod.id}`, service.id, podNode.id, labelsToString(service.selector), "ok"));
      context.edges.push(flowEdge(`${flowId}:pod->port:${match.pod.id}#${match.portNumber}`, podNode.id, portNode.id, stringifyTargetPort(servicePort), "ok"));
    }

    const networkIssue = buildIngressIsolationIssue(cluster, flowId, service, resolvedBackends, sourcePods, sourceDescription);
    if (networkIssue) {
      context.issues.push(networkIssue);
      markNodeById(context.nodes, service.id, networkIssue.severity === "critical" ? "broken" : "warning");
      for (const backend of resolvedBackends) {
        markNodeById(context.nodes, backend.pod.id, networkIssue.severity === "critical" ? "broken" : "warning");
      }
      for (const edge of context.edges.filter((edge) => edge.id.startsWith(`${flowId}:service->pod:`))) {
        edge.status = networkIssue.severity === "critical" ? "broken" : "warning";
        edge.reason = "Traffic is likely blocked by NetworkPolicy";
      }
    }
    return;
  }

  for (const endpoint of publishedEndpoints.readyAddresses) {
    const endpointId = endpoint.targetRef?.id ?? `endpoint:${service.namespace}/${service.name}:${endpoint.ip ?? "unknown"}`;
    const endpointLabel = endpoint.targetRef?.name ?? endpoint.ip ?? "external-endpoint";
    context.nodes.push(flowNode(endpointId, endpointLabel, endpoint.targetRef?.kind ?? "Endpoint", endpoint.ready === false ? "warning" : "ok", endpoint.targetRef));
    context.edges.push(flowEdge(`${flowId}:service->endpoint:${endpointId}`, service.id, endpointId, stringifyTargetPort(servicePort), endpoint.ready === false ? "warning" : "ok"));
  }
}

function resolveServiceEndpointState(cluster: ClusterModel, service: ServiceResource): ServiceEndpointState {
  const slices = cluster.endpointSlicesByServiceKey.get(service.id) ?? [];
  if (slices.length > 0) {
    return {
      hasPublishedData: true,
      readyAddresses: slices.flatMap((slice) => slice.endpoints.filter((endpoint) => endpoint.ready !== false)),
      notReadyAddresses: slices.flatMap((slice) => slice.endpoints.filter((endpoint) => endpoint.ready === false)),
      ports: slices.flatMap((slice) => slice.ports),
    };
  }

  const endpoints = cluster.endpointsByServiceKey.get(service.id);
  if (!endpoints) {
    return {
      hasPublishedData: false,
      readyAddresses: [],
      notReadyAddresses: [],
      ports: [],
    };
  }

  return {
    hasPublishedData: true,
    readyAddresses: endpoints.addresses,
    notReadyAddresses: endpoints.notReadyAddresses,
    ports: endpoints.ports,
  };
}

function resolvePublishedBackendMatches(cluster: ClusterModel, endpointState: ServiceEndpointState): ResolvedBackendMatch[] {
  if (endpointState.readyAddresses.length === 0 || endpointState.ports.length === 0) {
    return [];
  }

  const matches: ResolvedBackendMatch[] = [];
  for (const address of endpointState.readyAddresses) {
    const pod = resolvePodForEndpointAddress(cluster, address);
    if (!pod) {
      continue;
    }

    for (const port of endpointState.ports) {
      matches.push({
        pod,
        portNumber: port.port,
        portName: port.name,
        source: "published-endpoint",
      });
    }
  }

  return mergeUnique(matches, (match) => `${match.pod.id}:${match.portNumber}:${match.portName ?? ""}`);
}

function resolvePodForEndpointAddress(cluster: ClusterModel, address: EndpointAddress): PodResource | undefined {
  if (address.targetRef?.kind === "Pod") {
    return cluster.pods.find((pod) => pod.id === address.targetRef?.id);
  }

  if (address.ip) {
    return cluster.pods.find((pod) => pod.podIP === address.ip);
  }

  return undefined;
}

function resolveServicePort(service: ServiceResource, portRef: number | string | undefined): ServicePort | undefined {
  if (portRef === undefined) {
    return service.ports[0];
  }

  return service.ports.find((port) => port.port === portRef || port.name === portRef);
}

function resolvePodTargetPort(
  pods: PodResource[],
  servicePort: ServicePort,
): { matches: Array<{ pod: PodResource; container: PodContainer; port: PodContainerPort }>; reason?: string } {
  const matches: Array<{ pod: PodResource; container: PodContainer; port: PodContainerPort }> = [];

  for (const pod of pods) {
    const targetPort = servicePort.targetPort ?? servicePort.port;
    for (const container of pod.containers) {
      for (const port of container.ports) {
        if (typeof targetPort === "number" && port.port === targetPort) {
          matches.push({ pod, container, port });
        } else if (typeof targetPort === "string" && port.name === targetPort) {
          matches.push({ pod, container, port });
        }
      }
    }
  }

  return { matches };
}

function buildSelectorMismatchIssue(flowId: string, service: ServiceResource, cluster: ClusterModel): Issue {
  const namespacePods = cluster.podsByNamespace.get(service.namespace ?? "default") ?? [];
  const suggestion = suggestSelector(service.selector ?? {}, namespacePods);
  const bestPod = suggestion
    ? namespacePods.find((pod) => Object.entries(suggestion).every(([key, value]) => pod.labels[key] === value))
    : undefined;

  return issue({
    id: `${flowId}:selector-mismatch`,
    flowId,
    severity: "critical",
    confidence: "high",
    category: "service",
    title: `Service ${service.namespace}/${service.name} has no matching Pods`,
    broken: `Service '${service.name}' has no endpoints because selector '${labelsToString(service.selector)}' matches zero Pods in namespace '${service.namespace}'.`,
    why: "Kubernetes only creates endpoints for Pods whose labels satisfy the Service selector. With no matches, the request chain stops at the Service layer.",
    where: `${formatRef(service)} -> Pod selection`,
    fix: suggestion
      ? `Update Service selector to '${labelsToString(suggestion)}', or relabel the intended Pods so they match '${labelsToString(service.selector)}'.`
      : `Update Service selector '${labelsToString(service.selector)}' so it matches the intended Pods in namespace '${service.namespace}'.`,
    evidence: [
      `Known Pods in namespace '${service.namespace}': ${namespacePods.map((pod) => `${pod.name} [${labelsToString(pod.labels)}]`).join("; ") || "<none>"}`,
      ...(bestPod ? [`Closest Pod: ${bestPod.name} [${labelsToString(bestPod.labels)}]`] : []),
    ],
    resources: [service],
  });
}

function buildPodReadinessIssue(
  flowId: string,
  service: ServiceResource,
  pods: PodResource[],
  sourceDescription: string,
): Issue {
  const readinessProbePods = pods.filter((pod) => pod.containers.some((container) => container.readinessProbe));
  const probeHint = readinessProbePods.length > 0
    ? " At least one matched Pod defines a readiness probe, so probe failure is a likely reason those Pods never become Service endpoints."
    : "";

  return issue({
    id: `${flowId}:pods-not-ready`,
    flowId,
    severity: "critical",
    confidence: readinessProbePods.length > 0 ? "high" : "medium",
    category: "pod",
    title: `Service ${service.namespace}/${service.name} has no ready endpoints`,
    broken: `Service '${service.name}' matches Pods, but every matched Pod is currently NotReady.`,
    why: `Kubernetes only adds Ready Pods to a Service's endpoints. The selector matches Pods, but traffic still cannot reach the application because readiness is failing.${probeHint}`,
    where: `${sourceDescription} -> ${formatRef(service)} -> Pod readiness`,
    fix: `Inspect and fix the matched Pods until they become Ready. Focus on readiness probe configuration, startup dependencies, and the Ready condition messages below.`,
    evidence: pods.map((pod) => `${pod.name}: ${summarizePodReadiness(pod)}`),
    resources: [service, ...pods],
  });
}

function buildPortMismatchIssue(
  flowId: string,
  service: ServiceResource,
  servicePort: ServicePort,
  pods: PodResource[],
  sourceDescription: string,
): Issue {
  const declaredPorts = mergeUnique(
    pods.flatMap((pod) => pod.containers.flatMap((container) => container.ports.map((port) => `${pod.name}:${port.port}${port.name ? `/${port.name}` : ""}`))),
    (value) => value,
  );
  const targetPort = stringifyTargetPort(servicePort);
  const isNamed = typeof servicePort.targetPort === "string";

  return issue({
    id: `${flowId}:port-mismatch`,
    flowId,
    severity: isNamed ? "critical" : "warning",
    confidence: isNamed ? "high" : "medium",
    category: "service",
    title: isNamed
      ? `Service ${service.namespace}/${service.name} targets a missing named port`
      : `Service ${service.namespace}/${service.name} likely targets the wrong container port`,
    broken: isNamed
      ? `Service '${service.name}' uses targetPort '${targetPort}', but none of the matched Pods declare a container port with that name.`
      : `Service '${service.name}' forwards to targetPort '${targetPort}', but the matched Pods only declare: ${declaredPorts.join(", ") || "<none>"}.`,
    why: isNamed
      ? "Named targetPorts must resolve to a declared container port name on the selected Pods. If the name is missing, endpoint resolution breaks."
      : "Kubernetes will still forward traffic to the numeric targetPort, but the manifests strongly suggest the workload was meant to listen on a different port.",
    where: `${sourceDescription} -> ${formatRef(service)} -> Pod container port`,
    fix: isNamed
      ? `Rename the container port to '${targetPort}', or update Service '${service.name}' to target one of the declared port names.`
      : `Align Service '${service.name}' targetPort with the application's actual listening port. If the Pods should listen on '${targetPort}', update the container configuration or declared containerPort to match.`,
    evidence: [
      `Service port ${servicePort.port} -> targetPort ${targetPort}`,
      `Declared container ports: ${declaredPorts.join(", ") || "<none>"}`,
    ],
    resources: [service, ...pods],
  });
}

function buildPublishedEndpointsMissingIssue(
  flowId: string,
  service: ServiceResource,
  readyPods: PodResource[],
  endpointState: ServiceEndpointState,
  sourceDescription: string,
): Issue {
  return issue({
    id: `${flowId}:published-no-endpoints`,
    flowId,
    severity: "critical",
    confidence: "medium",
    category: "service",
    title: `Service ${service.namespace}/${service.name} has no published endpoints`,
    broken: `Service '${service.name}' selects Ready Pods, but its EndpointSlice/Endpoints objects contain no ready backend addresses.`,
    why: "The request chain breaks at the Endpoints layer. Kubernetes has not published any backend addresses for the Service, so traffic cannot be forwarded to the Pods.",
    where: `${sourceDescription} -> ${formatRef(service)} -> Endpoints`,
    fix: `Inspect the Service's EndpointSlice/Endpoints objects and controller state. If the Service uses a named targetPort, verify that the selected Pods expose that named port exactly.`,
    evidence: [
      `Ready Pods selected by Service: ${readyPods.map((pod) => pod.name).join(", ") || "<none>"}`,
      `Published ready addresses: ${endpointState.readyAddresses.length}`,
      `Published notReady addresses: ${endpointState.notReadyAddresses.length}`,
      `Published endpoint ports: ${endpointState.ports.map((port) => `${port.name ?? "<unnamed>"}=${port.port}`).join(", ") || "<none>"}`,
    ],
    resources: [service, ...readyPods],
  });
}

function detectIngressSources(
  cluster: ClusterModel,
  ingress: IngressResource,
  options: AnalyzeOptions,
): NetworkSource[] | undefined {
  const explicitSources = detectExplicitSources(cluster, options);
  if (explicitSources) {
    return explicitSources;
  }

  const className = ingress.className?.toLowerCase();
  const candidates = cluster.pods.filter((pod) => {
    const namespace = pod.namespace?.toLowerCase() ?? "";
    const labelValues = CONTROLLER_LABEL_HINTS
      .map((key) => pod.labels[key])
      .filter((value): value is string => typeof value === "string")
      .join(" ")
      .toLowerCase();

    if (className && labelValues.includes(className)) {
      return true;
    }

    return namespace.includes("ingress") || labelValues.includes("ingress") || labelValues.includes("traefik") || labelValues.includes("nginx");
  });

  if (candidates.length === 0) {
    return undefined;
  }

  return candidates.map((pod) => ({
    kind: "controller",
    pod,
    namespace: cluster.namespaceByName.get(pod.namespace ?? "default"),
  }));
}

function detectExplicitSources(cluster: ClusterModel, options: AnalyzeOptions): NetworkSource[] | undefined {
  if (!options.sourceNamespace && !options.sourceLabels) {
    return undefined;
  }

  const labels = options.sourceLabels ?? {};
  return cluster.pods.filter((pod) => {
    if (options.sourceNamespace && pod.namespace !== options.sourceNamespace) {
      return false;
    }

    return selectorMatches(labels, pod.labels);
  }).map((pod) => ({
    kind: "pod",
    pod,
    namespace: cluster.namespaceByName.get(pod.namespace ?? "default"),
  }));
}

function buildIngressIsolationIssue(
  cluster: ClusterModel,
  flowId: string,
  service: ServiceResource,
  backends: ResolvedBackendMatch[],
  sources: NetworkSource[] | undefined,
  sourceDescription: string,
): Issue | undefined {
  const uniqueBackendPods = mergeUnique(backends, (backend) => `${backend.pod.id}`);
  const isolatedPods = uniqueBackendPods
    .map((backend) => ({
      pod: backend.pod,
      backends: backends.filter((candidate) => candidate.pod.id === backend.pod.id),
      policies: (cluster.networkPoliciesByNamespace.get(backend.pod.namespace ?? "default") ?? [])
        .filter((policy) => selectorMatches(policy.podSelector, backend.pod.labels) && isIngressPolicy(policy.policyTypes, policy.ingress.length > 0)),
    }))
    .filter((entry) => entry.policies.length > 0);

  if (isolatedPods.length === 0) {
    return undefined;
  }

  const allPolicies = mergeUnique(isolatedPods.flatMap((entry) => entry.policies), (policy) => policy.id);
  const relevantPorts = mergeUnique(backends.map((backend) => `${backend.portNumber}${backend.portName ? `/${backend.portName}` : ""}`), (value) => value);
  if (!sources || sources.length === 0) {
    const denyAll = allPolicies.some((policy) => policy.ingress.length === 0);
    if (!denyAll) {
      return undefined;
    }

    return issue({
      id: `${flowId}:networkpolicy-isolation`,
      flowId,
      severity: "warning",
      confidence: "medium",
      category: "networkpolicy",
      title: `NetworkPolicy likely blocks traffic to Service ${service.namespace}/${service.name}`,
      broken: `At least one selected backend Pod is isolated by NetworkPolicy, and the cluster snapshot does not make the allowed ingress source obvious.`,
      why: "When a Pod is selected by an ingress-isolating NetworkPolicy, only explicitly allowed sources can connect. This often blocks Ingress controller traffic silently.",
      where: `${sourceDescription} -> ${formatRef(service)} -> Pod network policy`,
      fix: `Verify that the backend NetworkPolicy allows traffic from your Ingress controller namespace or Pod labels to the backend Pod ports: ${relevantPorts.join(", ")}.`,
      evidence: allPolicies.map((policy) => `${policy.name}: policyTypes=[${policy.policyTypes.join(", ") || "default"}], ingressRules=${policy.ingress.length}`),
      resources: [service, ...allPolicies],
    });
  }

  const blockedByPod = isolatedPods.filter(({ backends, policies }) => {
    return !sources.some((source) => backends.some((backend) => policies.some((policy) => ingressRuleAllowsSource(policy, source, backend))));
  });

  if (blockedByPod.length === 0) {
    return undefined;
  }

  const allBlocked = blockedByPod.length === uniqueBackendPods.length;
  return issue({
    id: `${flowId}:networkpolicy-block`,
    flowId,
    severity: allBlocked ? "critical" : "warning",
    confidence: "high",
    category: "networkpolicy",
    title: allBlocked
      ? `NetworkPolicy blocks traffic to Service ${service.namespace}/${service.name}`
      : `NetworkPolicy partially blocks traffic to Service ${service.namespace}/${service.name}`,
    broken: allBlocked
      ? `Selected backend Pods are isolated by NetworkPolicy, and none of the detected source Pods are allowed to connect to the backend Pod ports ${relevantPorts.join(", ")}.`
      : `Some backend Pods selected by Service '${service.name}' are isolated by NetworkPolicy, so requests may fail intermittently depending on which Pod receives the connection.`,
    why: allBlocked
      ? "The request chain resolves through Ingress and Service, but Layer 3/4 policy prevents packets from reaching the application Pods."
      : "At least one backend Pod can still receive traffic, but NetworkPolicy is preventing access to other selected Pods and can produce partial or flaky failures.",
    where: `${sourceDescription} -> ${formatRef(service)} -> Pod network policy`,
    fix: `Add an ingress rule that allows traffic from the source namespace/pod labels to the backend Pod ports ${relevantPorts.join(", ")}, or relax the Pod selector so the blocking policy no longer selects this workload.`,
    evidence: blockedByPod.flatMap(({ pod, policies }) => [
      `${pod.name}: blocked by ${policies.map((policy) => policy.name).join(", ")}`,
      `Detected sources: ${sources.map((source) => `${source.pod.namespace}/${source.pod.name} [${labelsToString(source.pod.labels)}]`).join("; ")}`,
    ]),
    resources: [service, ...blockedByPod.map((entry) => entry.pod), ...allPolicies],
  });
}

function ingressRuleAllowsSource(policy: NetworkPolicyResource, source: NetworkSource, backend: ResolvedBackendMatch): boolean {
  if (policy.ingress.length === 0) {
    return false;
  }

  return policy.ingress.some((rule) => {
    if (!ruleAllowsBackendPort(rule.ports, backend)) {
      return false;
    }

    if (rule.from === undefined) {
      return true;
    }

    if (rule.from.length === 0) {
      return false;
    }

    return rule.from.some((peer) => peerMatchesPod(peer, source.pod, source.namespace, policy.namespace ?? "default"));
  });
}

function ruleAllowsBackendPort(ports: NetworkPolicyResource["ingress"][number]["ports"], backend: ResolvedBackendMatch): boolean {
  if (ports === undefined) {
    return true;
  }

  if (ports.length === 0) {
    return false;
  }

  return ports.some((policyPort) => {
    const expectedProtocol = policyPort.protocol ?? "TCP";
    if (expectedProtocol !== "TCP") {
      return false;
    }

    if (policyPort.port === undefined) {
      return true;
    }

    if (typeof policyPort.port === "number") {
      return rulePortsAllow([policyPort], backend.portNumber, "TCP");
    }

    return policyPort.port === backend.portName;
  });
}

function analyzeDnsRisks(cluster: ClusterModel): Issue[] {
  const dnsPods = cluster.pods.filter((pod) => {
    const name = pod.name.toLowerCase();
    const values = Object.values(pod.labels).join(" ").toLowerCase();
    return pod.namespace === "kube-system"
      && (values.includes("dns") || values.includes("coredns") || name.includes("coredns") || name.includes("kube-dns"));
  });

  if (dnsPods.length === 0) {
    return [];
  }

  const dnsIssues: Issue[] = [];
  for (const pod of cluster.pods) {
    if (dnsPods.some((dnsPod) => dnsPod.id === pod.id)) {
      continue;
    }

    const policies = (cluster.networkPoliciesByNamespace.get(pod.namespace ?? "default") ?? [])
      .filter((policy) => selectorMatches(policy.podSelector, pod.labels) && isEgressPolicy(policy.policyTypes, policy.egress.length > 0));

    if (policies.length === 0) {
      continue;
    }

    const dnsAllowed = dnsPods.some((dnsPod) => policies.some((policy) => egressRuleAllowsDestination(
      cluster,
      policy,
      dnsPod,
    )));
    if (dnsAllowed) {
      continue;
    }

    dnsIssues.push(issue({
      id: `dns:${pod.namespace}/${pod.name}`,
      severity: "warning",
      confidence: "high",
      category: "dns",
      title: `Pod ${pod.namespace}/${pod.name} may not be able to resolve cluster DNS`,
      broken: `Pod '${pod.name}' is egress-isolated by NetworkPolicy, and no rule clearly allows traffic to cluster DNS on port 53.`,
      why: "Deny-all or tightly scoped egress policies frequently break in-cluster DNS silently. When that happens, Service lookups fail even though the target Services and Pods are healthy.",
      where: `${formatRef(pod)} -> Cluster DNS`,
      fix: `Allow TCP/UDP 53 egress from Pod '${pod.name}' to CoreDNS or kube-dns Pods in namespace 'kube-system'.`,
      evidence: [
        `Policies selecting pod: ${policies.map((policy) => policy.name).join(", ")}`,
        `Detected DNS pods: ${dnsPods.map((dnsPod) => `${dnsPod.namespace}/${dnsPod.name}`).join(", ")}`,
      ],
      resources: [pod, ...policies],
    }));
  }

  return dnsIssues;
}

function egressRuleAllowsDestination(
  cluster: ClusterModel,
  policy: NetworkPolicyResource,
  destinationPod: PodResource,
): boolean {
  if (policy.egress.length === 0) {
    return false;
  }

  const destinationNamespace = cluster.namespaceByName.get(destinationPod.namespace ?? "default");
  return policy.egress.some((rule) => {
    const tcpAllowed = rulePortsAllow(rule.ports, 53, "TCP");
    const udpAllowed = rulePortsAllow(rule.ports, 53, "UDP");
    if (!tcpAllowed && !udpAllowed) {
      return false;
    }

    if (rule.to === undefined) {
      return true;
    }

    if (rule.to.length === 0) {
      return false;
    }

    return rule.to.some((peer) => {
      if (peer.ipBlock) {
        return false;
      }

      if (!peer.namespaceSelector && !peer.podSelector) {
        return true;
      }

      if (peer.namespaceSelector && !selectorMatches(peer.namespaceSelector, destinationNamespace?.labels ?? {})) {
        return false;
      }

      if (!peer.namespaceSelector && peer.podSelector) {
        if (destinationPod.namespace !== policy.namespace) {
          return false;
        }

        return selectorMatches(peer.podSelector, destinationPod.labels);
      }

      return selectorMatches(peer.podSelector, destinationPod.labels);
    });
  });
}

function finalizeFlow(
  flowId: string,
  description: string,
  context: FlowContext,
  entry: AnalyzedFlow["entry"] = { type: "request" },
): AnalyzedFlow {
  const status = context.issues.some((item) => item.severity === "critical")
    ? "broken"
    : context.issues.some((item) => item.severity === "warning")
      ? "warning"
      : "ok";

  for (const node of context.nodes) {
    if (node.kind === "Ingress" || node.kind === "Service" || node.kind === "Pod" || node.kind === "ContainerPort" || node.kind === "Request") {
      if (node.status === "ok" && status !== "ok") {
        node.status = status;
      }
    }
  }

  return {
    id: flowId,
    description,
    status,
    entry,
    chain: mergeUnique(context.nodes, (node) => node.id),
    edges: mergeUnique(context.edges, (edge) => edge.id),
    issues: context.issues,
  };
}

function extractFlowEdges(flow: AnalyzedFlow): FlowEdge[] {
  return flow.edges;
}

function issue(input: Omit<Issue, "resources"> & { resources: ResourceRef[] }): Issue {
  return {
    ...input,
    resources: mergeUnique(input.resources, (resource) => resource.id),
  };
}

function pushIssue(issueMap: Map<string, Issue>, next: Issue): void {
  const existing = issueMap.get(next.id);
  if (!existing || issuePriority(next.severity, next.confidence) > issuePriority(existing.severity, existing.confidence)) {
    issueMap.set(next.id, next);
  }
}

function ingressFlowDescription(rule: IngressBackendRef, ingress: IngressResource): string {
  return `${ingress.namespace}/${ingress.name} ${rule.host ?? "*"}${normalizePath(rule.path)}`;
}

function routeLabel(rule: IngressBackendRef): string {
  return `${rule.host ?? "*"} ${normalizePath(rule.path)}`;
}

function serviceEdgeLabel(port: number | string | undefined): string | undefined {
  return port === undefined ? undefined : String(port);
}

function flowNode(
  id: string,
  label: string,
  kind: string,
  status: "ok" | "warning" | "broken",
  resource?: ResourceRef,
): FlowNode {
  return { id, label, kind, status, resource };
}

function flowEdge(
  id: string,
  from: string,
  to: string,
  label: string | undefined,
  status: "ok" | "warning" | "broken",
  reason?: string,
): FlowEdge {
  return { id, from, to, label, status, reason };
}

function markNode(node: FlowNode, status: "ok" | "warning" | "broken"): void {
  node.status = status;
}

function markNodeById(nodes: FlowNode[], id: string, status: "ok" | "warning" | "broken"): void {
  const node = nodes.find((item) => item.id === id);
  if (node) {
    node.status = status;
  }
}

function markEdge(edges: FlowEdge[], id: string, status: "ok" | "warning" | "broken", reason?: string): void {
  const edge = edges.find((item) => item.id === id);
  if (edge) {
    edge.status = status;
    edge.reason = reason;
  }
}
