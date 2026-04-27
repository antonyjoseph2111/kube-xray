export type Labels = Record<string, string>;

export interface KubernetesObject {
  apiVersion?: string;
  kind: string;
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Labels;
    annotations?: Labels;
    ownerReferences?: Array<{ kind?: string; name?: string }>;
  };
  spec?: Record<string, unknown>;
  status?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ResourceRef {
  id: string;
  kind: string;
  name: string;
  namespace?: string;
}

export interface NamespaceResource extends ResourceRef {
  labels: Labels;
}

export interface PodContainerPort {
  name?: string;
  port: number;
  protocol?: string;
}

export interface PodContainer {
  name: string;
  ports: PodContainerPort[];
  readinessProbe?: Record<string, unknown>;
}

export interface ContainerStatus {
  name: string;
  ready: boolean;
  restartCount: number;
  state?: Record<string, unknown>;
}

export interface PodResource extends ResourceRef {
  labels: Labels;
  phase: string;
  ready: boolean;
  readyReason?: string;
  readyMessage?: string;
  podIP?: string;
  ownerRefs: Array<{ kind?: string; name?: string }>;
  containers: PodContainer[];
  containerStatuses: ContainerStatus[];
}

export interface ServicePort {
  name?: string;
  port: number;
  targetPort?: number | string;
  protocol?: string;
}

export interface ServiceResource extends ResourceRef {
  labels: Labels;
  type?: string;
  selector?: Labels;
  hasSelector: boolean;
  ports: ServicePort[];
  clusterIP?: string;
}

export interface IngressBackendRef {
  host?: string;
  path: string;
  pathType: string;
  serviceName?: string;
  servicePort?: number | string;
  isDefaultBackend?: boolean;
}

export interface IngressResource extends ResourceRef {
  labels: Labels;
  className?: string;
  rules: IngressBackendRef[];
}

export interface EndpointAddress {
  ip?: string;
  targetRef?: ResourceRef;
  ready?: boolean;
}

export interface EndpointPort {
  name?: string;
  port: number;
  protocol?: string;
}

export interface EndpointsResource extends ResourceRef {
  addresses: EndpointAddress[];
  notReadyAddresses: EndpointAddress[];
  ports: EndpointPort[];
}

export interface EndpointSliceResource extends ResourceRef {
  serviceName?: string;
  addressType?: string;
  endpoints: EndpointAddress[];
  ports: EndpointPort[];
}

export interface LabelSelectorRequirement {
  key: string;
  operator: string;
  values?: string[];
}

export interface LabelSelector {
  matchLabels?: Labels;
  matchExpressions?: LabelSelectorRequirement[];
}

export interface NetworkPolicyPeer {
  namespaceSelector?: LabelSelector;
  podSelector?: LabelSelector;
  ipBlock?: {
    cidr: string;
    except?: string[];
  };
}

export interface NetworkPolicyPort {
  protocol?: string;
  port?: number | string;
  endPort?: number;
}

export interface NetworkPolicyRule {
  from?: NetworkPolicyPeer[];
  to?: NetworkPolicyPeer[];
  ports?: NetworkPolicyPort[];
}

export interface NetworkPolicyResource extends ResourceRef {
  labels: Labels;
  podSelector: LabelSelector;
  ingress: NetworkPolicyRule[];
  egress: NetworkPolicyRule[];
  policyTypes: string[];
}

export interface ClusterModel {
  objects: KubernetesObject[];
  namespaces: NamespaceResource[];
  pods: PodResource[];
  services: ServiceResource[];
  ingresses: IngressResource[];
  endpoints: EndpointsResource[];
  endpointSlices: EndpointSliceResource[];
  networkPolicies: NetworkPolicyResource[];
  namespaceByName: Map<string, NamespaceResource>;
  podsByNamespace: Map<string, PodResource[]>;
  servicesByKey: Map<string, ServiceResource>;
  ingressesByKey: Map<string, IngressResource>;
  endpointsByServiceKey: Map<string, EndpointsResource>;
  endpointSlicesByServiceKey: Map<string, EndpointSliceResource[]>;
  networkPoliciesByNamespace: Map<string, NetworkPolicyResource[]>;
}

export type Severity = "critical" | "warning" | "info";
export type Confidence = "high" | "medium" | "low";
export type NodeStatus = "ok" | "warning" | "broken";

export interface Issue {
  id: string;
  severity: Severity;
  confidence: Confidence;
  category: string;
  title: string;
  broken: string;
  why: string;
  where: string;
  fix: string;
  evidence: string[];
  resources: ResourceRef[];
  flowId?: string;
}

export interface FlowNode {
  id: string;
  label: string;
  kind: string;
  status: NodeStatus;
  resource?: ResourceRef;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  status: NodeStatus;
  reason?: string;
}

export interface AnalyzedFlow {
  id: string;
  description: string;
  status: NodeStatus;
  entry: {
    type: "ingress" | "service" | "request";
    host?: string;
    path?: string;
    ingress?: ResourceRef;
    service?: ResourceRef;
  };
  chain: FlowNode[];
  edges: FlowEdge[];
  issues: Issue[];
}

export interface GraphModel {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface AnalysisResult {
  summary: {
    resources: Record<string, number>;
    flowsAnalyzed: number;
    brokenFlows: number;
    warningFlows: number;
    issueCount: number;
  };
  flows: AnalyzedFlow[];
  issues: Issue[];
  graph: GraphModel;
}

export interface AnalyzeOptions {
  host?: string;
  path?: string;
  namespace?: string;
  ingress?: string;
  service?: string;
  sourceNamespace?: string;
  sourceLabels?: Labels;
}
