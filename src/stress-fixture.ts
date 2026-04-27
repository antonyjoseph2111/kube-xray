import { stringify } from "yaml";

import type { KubernetesObject } from "./types.js";

export interface StressExpectations {
  flowsAnalyzed: number;
  brokenFlows: number;
  warningFlows: number;
  issueCount: number;
  categoryCounts: Record<string, number>;
}

export interface StressFixture {
  objects: KubernetesObject[];
  yaml: string;
  expectations: StressExpectations;
}

const SCENARIO_COUNT = 8;

export function buildStressFixture(appCount = 80, dnsIsolatedCount = 20): StressFixture {
  if (appCount % SCENARIO_COUNT !== 0) {
    throw new Error(`appCount must be divisible by ${SCENARIO_COUNT} so each stress scenario appears evenly.`);
  }

  const objects: KubernetesObject[] = [
    namespace("default", { "kubernetes.io/metadata.name": "default" }),
    namespace("ingress-nginx", { "kubernetes.io/metadata.name": "ingress-nginx" }),
    namespace("kube-system", { "kubernetes.io/metadata.name": "kube-system" }),
    readyPod({
      namespace: "ingress-nginx",
      name: "ingress-nginx-controller",
      labels: {
        "app.kubernetes.io/name": "ingress-nginx",
        "app.kubernetes.io/component": "controller",
      },
      containerPortName: "http",
      containerPort: 80,
    }),
    readyPod({
      namespace: "kube-system",
      name: "coredns-123",
      labels: {
        "k8s-app": "kube-dns",
      },
      containerPortName: "dns",
      containerPort: 53,
    }),
  ];

  const perScenario = appCount / SCENARIO_COUNT;
  const expectations: StressExpectations = {
    flowsAnalyzed: appCount,
    brokenFlows: appCount - perScenario,
    warningFlows: 0,
    issueCount: appCount - perScenario + dnsIsolatedCount,
    categoryCounts: {
      "selector-mismatch": perScenario,
      "missing-service-port": perScenario,
      "pods-not-ready": perScenario,
      "port-mismatch": perScenario,
      "networkpolicy-block": perScenario,
      "missing-service": perScenario,
      "service-without-endpoints": perScenario,
      dns: dnsIsolatedCount,
    },
  };

  for (let index = 0; index < appCount; index += 1) {
    const app = `app-${index}`;
    const host = `${app}.example.com`;
    const scenario = index % SCENARIO_COUNT;
    switch (scenario) {
      case 0:
        objects.push(...healthyRoute(app, host));
        break;
      case 1:
        objects.push(...selectorMismatchRoute(app, host));
        break;
      case 2:
        objects.push(...missingServicePortRoute(app, host));
        break;
      case 3:
        objects.push(...notReadyRoute(app, host));
        break;
      case 4:
        objects.push(...namedPortMismatchRoute(app, host));
        break;
      case 5:
        objects.push(...networkPolicyBlockedRoute(app, host));
        break;
      case 6:
        objects.push(...missingServiceRoute(app, host));
        break;
      case 7:
        objects.push(...selectorlessServiceRoute(app, host));
        break;
      default:
        break;
    }
  }

  for (let index = 0; index < dnsIsolatedCount; index += 1) {
    const name = `dns-client-${index}`;
    objects.push(
      readyPod({
        namespace: "default",
        name,
        labels: {
          app: name,
          role: "dns-client",
        },
        containerPortName: "http",
        containerPort: 8080,
      }),
      {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: {
          name: `${name}-deny-egress`,
          namespace: "default",
        },
        spec: {
          podSelector: {
            matchLabels: {
              app: name,
            },
          },
          policyTypes: ["Egress"],
        },
      },
    );
  }

  return {
    objects,
    yaml: objects.map((object) => stringify(object).trim()).join("\n---\n"),
    expectations,
  };
}

function healthyRoute(app: string, host: string): KubernetesObject[] {
  return [
    readyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app },
      containerPortName: "http",
      containerPort: 8080,
    }),
    service(app, { app }, 80, "http"),
    ingress(app, host, app, 80),
  ];
}

function selectorMismatchRoute(app: string, host: string): KubernetesObject[] {
  return [
    readyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app: `${app}-live` },
      containerPortName: "http",
      containerPort: 8080,
    }),
    service(app, { app }, 80, "http"),
    ingress(app, host, app, 80),
  ];
}

function missingServicePortRoute(app: string, host: string): KubernetesObject[] {
  return [
    readyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app },
      containerPortName: "http",
      containerPort: 8080,
    }),
    service(app, { app }, 80, "http"),
    ingress(app, host, app, 81),
  ];
}

function notReadyRoute(app: string, host: string): KubernetesObject[] {
  return [
    notReadyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app },
      containerPortName: "http",
      containerPort: 8080,
    }),
    service(app, { app }, 80, "http"),
    ingress(app, host, app, 80),
  ];
}

function namedPortMismatchRoute(app: string, host: string): KubernetesObject[] {
  return [
    readyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app },
      containerPortName: "web",
      containerPort: 8080,
    }),
    service(app, { app }, 80, "http"),
    ingress(app, host, app, 80),
  ];
}

function networkPolicyBlockedRoute(app: string, host: string): KubernetesObject[] {
  return [
    readyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app },
      containerPortName: "http",
      containerPort: 8080,
    }),
    service(app, { app }, 80, "http"),
    ingress(app, host, app, 80),
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: {
        name: `${app}-deny-ingress`,
        namespace: "default",
      },
      spec: {
        podSelector: {
          matchLabels: { app },
        },
        policyTypes: ["Ingress"],
      },
    },
  ];
}

function missingServiceRoute(app: string, host: string): KubernetesObject[] {
  return [
    readyPod({
      namespace: "default",
      name: `${app}-pod`,
      labels: { app },
      containerPortName: "http",
      containerPort: 8080,
    }),
    ingress(app, host, `${app}-missing`, 80),
  ];
}

function selectorlessServiceRoute(app: string, host: string): KubernetesObject[] {
  return [
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: app,
        namespace: "default",
      },
      spec: {
        ports: [
          {
            name: "http",
            port: 80,
            targetPort: 8080,
          },
        ],
      },
    },
    ingress(app, host, app, 80),
  ];
}

function namespace(name: string, labels: Record<string, string>): KubernetesObject {
  return {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name,
      labels,
    },
  };
}

function ingress(name: string, host: string, serviceName: string, port: number): KubernetesObject {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "Ingress",
    metadata: {
      name,
      namespace: "default",
    },
    spec: {
      ingressClassName: "nginx",
      rules: [
        {
          host,
          http: {
            paths: [
              {
                path: "/",
                pathType: "Prefix",
                backend: {
                  service: {
                    name: serviceName,
                    port: {
                      number: port,
                    },
                  },
                },
              },
            ],
          },
        },
      ],
    },
  };
}

function service(name: string, selector: Record<string, string>, port: number, targetPort: number | string): KubernetesObject {
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name,
      namespace: "default",
    },
    spec: {
      selector,
      ports: [
        {
          name: "http",
          port,
          targetPort,
        },
      ],
    },
  };
}

function readyPod(input: {
  namespace: string;
  name: string;
  labels: Record<string, string>;
  containerPortName: string;
  containerPort: number;
}): KubernetesObject {
  return pod(input, true);
}

function notReadyPod(input: {
  namespace: string;
  name: string;
  labels: Record<string, string>;
  containerPortName: string;
  containerPort: number;
}): KubernetesObject {
  return pod(input, false);
}

function pod(
  input: {
    namespace: string;
    name: string;
    labels: Record<string, string>;
    containerPortName: string;
    containerPort: number;
  },
  ready: boolean,
): KubernetesObject {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: input.name,
      namespace: input.namespace,
      labels: input.labels,
    },
    spec: {
      containers: [
        {
          name: "app",
          image: "ghcr.io/example/app:latest",
          ports: [
            {
              name: input.containerPortName,
              containerPort: input.containerPort,
            },
          ],
          readinessProbe: {
            httpGet: {
              path: "/ready",
              port: input.containerPortName,
            },
          },
        },
      ],
    },
    status: ready
      ? {
        phase: "Running",
        conditions: [
          {
            type: "Ready",
            status: "True",
          },
        ],
        containerStatuses: [
          {
            name: "app",
            ready: true,
            restartCount: 0,
            state: {
              running: {},
            },
          },
        ],
      }
      : {
        phase: "Running",
        conditions: [
          {
            type: "Ready",
            status: "False",
            reason: "ContainersNotReady",
            message: "containers with unready status: [app]",
          },
        ],
        containerStatuses: [
          {
            name: "app",
            ready: false,
            restartCount: 0,
            state: {
              running: {},
            },
          },
        ],
      },
  };
}
