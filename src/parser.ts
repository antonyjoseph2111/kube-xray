import { readFile } from "node:fs/promises";
import { parseAllDocuments } from "yaml";

import type {
  ClusterModel,
  EndpointAddress,
  EndpointPort,
  EndpointSliceResource,
  EndpointsResource,
  IngressBackendRef,
  IngressResource,
  KubernetesObject,
  LabelSelector,
  NamespaceResource,
  NetworkPolicyPeer,
  NetworkPolicyPort,
  NetworkPolicyResource,
  NetworkPolicyRule,
  PodContainer,
  PodResource,
  ResourceRef,
  ServicePort,
  ServiceResource,
} from "./types.js";
import { asLabels, makeRef, resourceId } from "./utils.js";

export async function loadClusterObjects(inputPath?: string): Promise<KubernetesObject[]> {
  if (inputPath) {
    const content = await readFile(inputPath, "utf8");
    return parseClusterText(content);
  }

  if (process.stdin.isTTY) {
    throw new Error("No input provided. Pass --input <file> or pipe cluster state on stdin.");
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return parseClusterText(Buffer.concat(chunks).toString("utf8"));
}

export function parseClusterText(content: string): KubernetesObject[] {
  const documents = parseAllDocuments(content);
  const objects: KubernetesObject[] = [];

  for (const document of documents) {
    if (document.errors.length > 0) {
      throw new Error(document.errors.map((error) => error.message).join("; "));
    }

    const value = document.toJSON();
    objects.push(...flattenObjects(value));
  }

  return objects;
}

function flattenObjects(value: unknown): KubernetesObject[] {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenObjects(item));
  }

  if (typeof value !== "object") {
    return [];
  }

  const resource = value as KubernetesObject;
  if (resource.kind === "List" && Array.isArray((resource as KubernetesObject & { items?: unknown[] }).items)) {
    return ((resource as KubernetesObject & { items: unknown[] }).items).flatMap((item) => flattenObjects(item));
  }

  if (!resource.kind || !resource.metadata?.name) {
    return [];
  }

  return [resource];
}

export function normalizeCluster(objects: KubernetesObject[]): ClusterModel {
  const namespaces: NamespaceResource[] = [];
  const pods: PodResource[] = [];
  const services: ServiceResource[] = [];
  const ingresses: IngressResource[] = [];
  const endpoints: EndpointsResource[] = [];
  const endpointSlices: EndpointSliceResource[] = [];
  const networkPolicies: NetworkPolicyResource[] = [];

  for (const object of objects) {
    switch (object.kind) {
      case "Namespace":
        namespaces.push(normalizeNamespace(object));
        break;
      case "Pod":
        pods.push(normalizePod(object));
        break;
      case "Service":
        services.push(normalizeService(object));
        break;
      case "Ingress":
        ingresses.push(normalizeIngress(object));
        break;
      case "Endpoints":
        endpoints.push(normalizeEndpoints(object));
        break;
      case "EndpointSlice":
        endpointSlices.push(normalizeEndpointSlice(object));
        break;
      case "NetworkPolicy":
        networkPolicies.push(normalizeNetworkPolicy(object));
        break;
      default:
        break;
    }
  }

  const namespaceByName = new Map(namespaces.map((namespace) => [namespace.name, namespace]));
  if (!namespaceByName.has("default")) {
    const defaultNamespace = normalizeNamespace({
      kind: "Namespace",
      metadata: {
        name: "default",
      },
    });
    namespaces.push(defaultNamespace);
    namespaceByName.set("default", defaultNamespace);
  }

  const podsByNamespace = new Map<string, PodResource[]>();
  for (const pod of pods) {
    pushToMapArray(podsByNamespace, pod.namespace ?? "default", pod);
  }

  const servicesByKey = new Map(services.map((service) => [service.id, service]));
  const ingressesByKey = new Map(ingresses.map((ingress) => [ingress.id, ingress]));
  const endpointsByServiceKey = new Map(endpoints.map((endpoint) => [resourceId("Service", endpoint.namespace, endpoint.name), endpoint]));
  const endpointSlicesByServiceKey = new Map<string, EndpointSliceResource[]>();
  const networkPoliciesByNamespace = new Map<string, NetworkPolicyResource[]>();

  for (const slice of endpointSlices) {
    if (!slice.serviceName) {
      continue;
    }

    pushToMapArray(endpointSlicesByServiceKey, resourceId("Service", slice.namespace, slice.serviceName), slice);
  }

  for (const policy of networkPolicies) {
    pushToMapArray(networkPoliciesByNamespace, policy.namespace ?? "default", policy);
  }

  return {
    objects,
    namespaces,
    pods,
    services,
    ingresses,
    endpoints,
    endpointSlices,
    networkPolicies,
    namespaceByName,
    podsByNamespace,
    servicesByKey,
    ingressesByKey,
    endpointsByServiceKey,
    endpointSlicesByServiceKey,
    networkPoliciesByNamespace,
  };
}

function pushToMapArray<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
    return;
  }

  map.set(key, [value]);
}

function normalizeNamespace(object: KubernetesObject): NamespaceResource {
  const name = object.metadata?.name ?? "default";
  return {
    ...makeRef("Namespace", undefined, name),
    labels: asLabels(object.metadata?.labels),
  };
}

function normalizePod(object: KubernetesObject): PodResource {
  const namespace = object.metadata?.namespace ?? "default";
  const name = object.metadata?.name ?? "<unknown>";
  const readyCondition = getReadyCondition(object.status);
  const containerStatuses = Array.isArray(object.status?.containerStatuses)
    ? object.status?.containerStatuses.map((status) => ({
      name: String((status as { name?: unknown }).name ?? "container"),
      ready: Boolean((status as { ready?: unknown }).ready),
      restartCount: Number((status as { restartCount?: unknown }).restartCount ?? 0),
      state: typeof (status as { state?: unknown }).state === "object" ? (status as { state?: Record<string, unknown> }).state : undefined,
    }))
    : [];

  const containers = Array.isArray(object.spec?.containers)
    ? object.spec?.containers.map((container) => normalizeContainer(container))
    : [];

  return {
    ...makeRef("Pod", namespace, name),
    labels: asLabels(object.metadata?.labels),
    phase: String(object.status?.phase ?? "Unknown"),
    ready: readyCondition?.status === "True" || (containerStatuses.length > 0 && containerStatuses.every((status) => status.ready)),
    readyReason: readyCondition?.reason ? String(readyCondition.reason) : undefined,
    readyMessage: readyCondition?.message ? String(readyCondition.message) : undefined,
    podIP: typeof object.status?.podIP === "string" ? object.status?.podIP : undefined,
    ownerRefs: object.metadata?.ownerReferences ?? [],
    containers,
    containerStatuses,
  };
}

function normalizeContainer(container: unknown): PodContainer {
  const typed = typeof container === "object" && container ? container as Record<string, unknown> : {};
  const ports = Array.isArray(typed.ports)
    ? typed.ports
      .filter((port): port is Record<string, unknown> => typeof port === "object" && port !== null && typeof port.containerPort === "number")
      .map((port) => ({
        name: typeof port.name === "string" ? port.name : undefined,
        port: port.containerPort as number,
        protocol: typeof port.protocol === "string" ? port.protocol : undefined,
      }))
    : [];

  return {
    name: typeof typed.name === "string" ? typed.name : "container",
    ports,
    readinessProbe: typeof typed.readinessProbe === "object" && typed.readinessProbe ? typed.readinessProbe as Record<string, unknown> : undefined,
  };
}

function normalizeService(object: KubernetesObject): ServiceResource {
  const namespace = object.metadata?.namespace ?? "default";
  const name = object.metadata?.name ?? "<unknown>";
  const selector = asLabels(object.spec?.selector);
  const ports = Array.isArray(object.spec?.ports)
    ? object.spec?.ports
      .filter((port): port is Record<string, unknown> => typeof port === "object" && port !== null && typeof port.port === "number")
      .map(normalizeServicePort)
    : [];

  return {
    ...makeRef("Service", namespace, name),
    labels: asLabels(object.metadata?.labels),
    type: typeof object.spec?.type === "string" ? object.spec?.type : undefined,
    selector: Object.keys(selector).length > 0 ? selector : undefined,
    hasSelector: Object.keys(selector).length > 0,
    ports,
    clusterIP: typeof object.spec?.clusterIP === "string" ? object.spec?.clusterIP : undefined,
  };
}

function normalizeServicePort(port: Record<string, unknown>): ServicePort {
  return {
    name: typeof port.name === "string" ? port.name : undefined,
    port: port.port as number,
    targetPort: typeof port.targetPort === "string" || typeof port.targetPort === "number" ? port.targetPort : undefined,
    protocol: typeof port.protocol === "string" ? port.protocol : undefined,
  };
}

function normalizeIngress(object: KubernetesObject): IngressResource {
  const namespace = object.metadata?.namespace ?? "default";
  const name = object.metadata?.name ?? "<unknown>";
  const rules: IngressBackendRef[] = [];

  const spec = object.spec ?? {};
  if (Array.isArray(spec.rules)) {
    for (const rule of spec.rules as Array<Record<string, unknown>>) {
      const host = typeof rule.host === "string" ? rule.host : undefined;
      const paths = Array.isArray((rule.http as { paths?: unknown[] } | undefined)?.paths)
        ? ((rule.http as { paths: Array<Record<string, unknown>> }).paths)
        : [];

      for (const path of paths) {
        const backend = normalizeIngressBackend(path.backend, host, path.path, path.pathType);
        if (backend) {
          rules.push(backend);
        }
      }
    }
  }

  const defaultBackend = normalizeIngressBackend(spec.defaultBackend, undefined, "/", "Prefix");
  if (defaultBackend) {
    rules.push({
      ...defaultBackend,
      isDefaultBackend: true,
    });
  }

  return {
    ...makeRef("Ingress", namespace, name),
    labels: asLabels(object.metadata?.labels),
    className: typeof spec.ingressClassName === "string" ? spec.ingressClassName : undefined,
    rules,
  };
}

function normalizeIngressBackend(
  backend: unknown,
  host: string | undefined,
  path: unknown,
  pathType: unknown,
): IngressBackendRef | undefined {
  const typed = typeof backend === "object" && backend ? backend as Record<string, unknown> : undefined;
  const service = typed && typeof typed.service === "object" && typed.service ? typed.service as Record<string, unknown> : undefined;
  if (!service || typeof service.name !== "string") {
    return undefined;
  }

  const servicePort = typeof (service.port as { number?: unknown } | undefined)?.number === "number"
    ? (service.port as { number: number }).number
    : typeof (service.port as { name?: unknown } | undefined)?.name === "string"
      ? (service.port as { name: string }).name
      : undefined;

  return {
    host,
    path: typeof path === "string" ? path : "/",
    pathType: typeof pathType === "string" ? pathType : "ImplementationSpecific",
    serviceName: service.name,
    servicePort,
  };
}

function normalizeEndpoints(object: KubernetesObject): EndpointsResource {
  const namespace = object.metadata?.namespace ?? "default";
  const name = object.metadata?.name ?? "<unknown>";
  const addresses: EndpointAddress[] = [];
  const notReadyAddresses: EndpointAddress[] = [];
  const ports: EndpointPort[] = [];

  if (Array.isArray(object.subsets)) {
    for (const subset of object.subsets as Array<Record<string, unknown>>) {
      for (const address of normalizeEndpointAddresses(subset.addresses, namespace, true)) {
        addresses.push(address);
      }

      for (const address of normalizeEndpointAddresses(subset.notReadyAddresses, namespace, false)) {
        notReadyAddresses.push(address);
      }

      for (const port of normalizeEndpointPorts(subset.ports)) {
        ports.push(port);
      }
    }
  }

  return {
    ...makeRef("Endpoints", namespace, name),
    addresses,
    notReadyAddresses,
    ports,
  };
}

function normalizeEndpointSlice(object: KubernetesObject): EndpointSliceResource {
  const namespace = object.metadata?.namespace ?? "default";
  const name = object.metadata?.name ?? "<unknown>";
  const serviceName = typeof object.metadata?.labels?.["kubernetes.io/service-name"] === "string"
    ? object.metadata?.labels?.["kubernetes.io/service-name"]
    : undefined;

  const endpoints = Array.isArray(object.endpoints)
    ? object.endpoints.flatMap((endpoint) => normalizeEndpointSliceAddress(endpoint, namespace))
    : [];

  const ports = normalizeEndpointPorts(object.ports);

  return {
    ...makeRef("EndpointSlice", namespace, name),
    serviceName,
    addressType: typeof object.addressType === "string" ? object.addressType : undefined,
    endpoints,
    ports,
  };
}

function normalizeEndpointAddresses(
  source: unknown,
  namespace: string,
  ready: boolean,
): EndpointAddress[] {
  if (!Array.isArray(source)) {
    return [];
  }

  return source
    .filter((address): address is Record<string, unknown> => typeof address === "object" && address !== null)
    .map((address) => ({
      ip: typeof address.ip === "string" ? address.ip : undefined,
      ready,
      targetRef: normalizeTargetRef(address.targetRef, namespace),
    }));
}

function normalizeEndpointSliceAddress(source: unknown, namespace: string): EndpointAddress[] {
  if (typeof source !== "object" || !source) {
    return [];
  }

  const typed = source as Record<string, unknown>;
  if (!Array.isArray(typed.addresses)) {
    return [];
  }

  return typed.addresses
    .filter((address): address is string => typeof address === "string")
    .map((address) => ({
      ip: address,
      ready: (typed.conditions as { ready?: unknown } | undefined)?.ready !== false,
      targetRef: normalizeTargetRef(typed.targetRef, namespace),
    }));
}

function normalizeEndpointPorts(source: unknown): EndpointPort[] {
  if (!Array.isArray(source)) {
    return [];
  }

  return source
    .filter((port): port is Record<string, unknown> => typeof port === "object" && port !== null && typeof port.port === "number")
    .map((port) => ({
      name: typeof port.name === "string" ? port.name : undefined,
      port: port.port as number,
      protocol: typeof port.protocol === "string" ? port.protocol : undefined,
    }));
}

function normalizeTargetRef(source: unknown, defaultNamespace: string): ResourceRef | undefined {
  if (typeof source !== "object" || !source) {
    return undefined;
  }

  const typed = source as Record<string, unknown>;
  if (typeof typed.kind !== "string" || typeof typed.name !== "string") {
    return undefined;
  }

  return makeRef(typed.kind, typeof typed.namespace === "string" ? typed.namespace : defaultNamespace, typed.name);
}

function normalizeNetworkPolicy(object: KubernetesObject): NetworkPolicyResource {
  const namespace = object.metadata?.namespace ?? "default";
  const name = object.metadata?.name ?? "<unknown>";
  const spec = object.spec ?? {};

  return {
    ...makeRef("NetworkPolicy", namespace, name),
    labels: asLabels(object.metadata?.labels),
    podSelector: normalizeLabelSelector(spec.podSelector),
    ingress: Array.isArray(spec.ingress) ? spec.ingress.map(normalizeNetworkPolicyRule) : [],
    egress: Array.isArray(spec.egress) ? spec.egress.map(normalizeNetworkPolicyRule) : [],
    policyTypes: Array.isArray(spec.policyTypes)
      ? spec.policyTypes.filter((value): value is string => typeof value === "string")
      : [],
  };
}

function normalizeNetworkPolicyRule(source: unknown): NetworkPolicyRule {
  const typed = typeof source === "object" && source ? source as Record<string, unknown> : {};
  return {
    from: Array.isArray(typed.from) ? typed.from.map(normalizePeer) : undefined,
    to: Array.isArray(typed.to) ? typed.to.map(normalizePeer) : undefined,
    ports: Array.isArray(typed.ports) ? typed.ports.map(normalizeNetworkPolicyPort) : undefined,
  };
}

function normalizePeer(source: unknown): NetworkPolicyPeer {
  const typed = typeof source === "object" && source ? source as Record<string, unknown> : {};
  const ipBlock = typeof typed.ipBlock === "object" && typed.ipBlock ? typed.ipBlock as Record<string, unknown> : undefined;
  return {
    namespaceSelector: normalizeLabelSelector(typed.namespaceSelector),
    podSelector: normalizeLabelSelector(typed.podSelector),
    ipBlock: ipBlock && typeof ipBlock.cidr === "string"
      ? {
        cidr: ipBlock.cidr,
        except: Array.isArray(ipBlock.except) ? ipBlock.except.filter((value): value is string => typeof value === "string") : undefined,
      }
      : undefined,
  };
}

function normalizeNetworkPolicyPort(source: unknown): NetworkPolicyPort {
  const typed = typeof source === "object" && source ? source as Record<string, unknown> : {};
  return {
    protocol: typeof typed.protocol === "string" ? typed.protocol : undefined,
    port: typeof typed.port === "number" || typeof typed.port === "string" ? typed.port : undefined,
    endPort: typeof typed.endPort === "number" ? typed.endPort : undefined,
  };
}

function normalizeLabelSelector(source: unknown): LabelSelector {
  if (typeof source !== "object" || !source) {
    return {};
  }

  const typed = source as Record<string, unknown>;
  return {
    matchLabels: asLabels(typed.matchLabels),
    matchExpressions: Array.isArray(typed.matchExpressions)
      ? typed.matchExpressions
        .filter((expression): expression is Record<string, unknown> => typeof expression === "object" && expression !== null && typeof expression.key === "string" && typeof expression.operator === "string")
        .map((expression) => ({
          key: expression.key as string,
          operator: expression.operator as string,
          values: Array.isArray(expression.values) ? expression.values.filter((value): value is string => typeof value === "string") : undefined,
        }))
      : undefined,
  };
}

function getReadyCondition(status: unknown): { status?: unknown; reason?: unknown; message?: unknown } | undefined {
  if (typeof status !== "object" || !status || !Array.isArray((status as { conditions?: unknown[] }).conditions)) {
    return undefined;
  }

  return (status as { conditions: Array<Record<string, unknown>> }).conditions.find((condition) => condition.type === "Ready");
}
