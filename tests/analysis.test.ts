import { describe, expect, it } from "vitest";

import { analyzeCluster } from "../src/analysis.js";
import { normalizeCluster, parseClusterText } from "../src/parser.js";
import { buildStressFixture } from "../src/stress-fixture.js";

function analyze(yaml: string, options?: Parameters<typeof analyzeCluster>[1]) {
  return analyzeCluster(normalizeCluster(parseClusterText(yaml)), options);
}

describe("Kube XRay analysis", () => {
  it("detects selector mismatches", () => {
    const result = analyze(`
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: api
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
`);

    expect(result.issues.some((issue) => issue.id.includes("selector-mismatch"))).toBe(true);
  });

  it("detects missing ingress service ports", () => {
    const result = analyze(`
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - name: web
      port: 80
      targetPort: 8080
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 81
`);

    expect(result.issues.some((issue) => issue.id.includes("missing-service-port"))).toBe(true);
  });

  it("detects not ready pods as endpoint failures", () => {
    const result = analyze(`
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 80
      readinessProbe:
        httpGet:
          path: /ready
          port: http
status:
  phase: Running
  conditions:
    - type: Ready
      status: "False"
      reason: ContainersNotReady
      message: "containers with unready status: [app]"
  containerStatuses:
    - name: app
      ready: false
      restartCount: 0
      state:
        running: {}
`);

    expect(result.issues.some((issue) => issue.id.includes("pods-not-ready"))).toBe(true);
  });

  it("detects missing named target ports", () => {
    const result = analyze(`
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - name: metrics
          containerPort: 9090
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
`);

    expect(result.issues.some((issue) => issue.id.includes("port-mismatch"))).toBe(true);
  });

  it("detects deny-all network policies when source pods are known", () => {
    const result = analyze(`
apiVersion: v1
kind: Namespace
metadata:
  name: ingress-nginx
  labels:
    kubernetes.io/metadata.name: ingress-nginx
---
apiVersion: v1
kind: Pod
metadata:
  name: ingress-controller
  namespace: ingress-nginx
  labels:
    app: ingress-nginx
spec:
  containers:
    - name: controller
      ports:
        - containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  ingressClassName: nginx
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 80
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: deny-all
  namespace: default
spec:
  podSelector:
    matchLabels:
      app: backend
  policyTypes:
    - Ingress
`, {
      host: "api.example.com",
      path: "/",
    });

    expect(result.issues.some((issue) => issue.id.includes("networkpolicy-block"))).toBe(true);
  });

  it("detects likely DNS failures caused by egress isolation", () => {
    const result = analyze(`
apiVersion: v1
kind: Namespace
metadata:
  name: kube-system
  labels:
    kubernetes.io/metadata.name: kube-system
---
apiVersion: v1
kind: Pod
metadata:
  name: coredns-123
  namespace: kube-system
  labels:
    k8s-app: kube-dns
spec:
  containers:
    - name: coredns
      ports:
        - containerPort: 53
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: api
  namespace: default
  labels:
    app: api
spec:
  containers:
    - name: api
      ports:
        - containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: deny-egress
  namespace: default
spec:
  podSelector:
    matchLabels:
      app: api
  policyTypes:
    - Egress
`);

    expect(result.issues.some((issue) => issue.id.startsWith("dns:"))).toBe(true);
  });

  it("detects missing backend services", () => {
    const result = analyze(`
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 80
`, {
      host: "api.example.com",
      path: "/",
    });

    expect(result.issues.some((issue) => issue.id.includes("missing-service"))).toBe(true);
  });

  it("detects selectorless services without endpoints", () => {
    const result = analyze(`
apiVersion: v1
kind: Service
metadata:
  name: external-backend
  namespace: default
spec:
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  rules:
    - host: external.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: external-backend
                port:
                  number: 80
`, {
      host: "external.example.com",
      path: "/",
    });

    expect(result.issues.some((issue) => issue.id.includes("service-without-endpoints"))).toBe(true);
  });

  it("does not flag network policy blocks when ingress traffic is explicitly allowed", () => {
    const result = analyze(`
apiVersion: v1
kind: Namespace
metadata:
  name: ingress-nginx
  labels:
    kubernetes.io/metadata.name: ingress-nginx
---
apiVersion: v1
kind: Pod
metadata:
  name: ingress-controller
  namespace: ingress-nginx
  labels:
    app.kubernetes.io/name: ingress-nginx
    app.kubernetes.io/component: controller
spec:
  containers:
    - name: controller
      ports:
        - containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  ingressClassName: nginx
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 80
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-ingress-controller
  namespace: default
spec:
  podSelector:
    matchLabels:
      app: backend
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
      ports:
        - protocol: TCP
          port: 80
`, {
      host: "api.example.com",
      path: "/",
    });

    expect(result.issues.some((issue) => issue.id.includes("networkpolicy-block"))).toBe(false);
  });

  it("uses the backend pod port for network policy checks when targetPort is named", () => {
    const result = analyze(`
apiVersion: v1
kind: Namespace
metadata:
  name: ingress-nginx
  labels:
    kubernetes.io/metadata.name: ingress-nginx
---
apiVersion: v1
kind: Pod
metadata:
  name: ingress-controller
  namespace: ingress-nginx
  labels:
    app.kubernetes.io/name: ingress-nginx
    app.kubernetes.io/component: controller
spec:
  containers:
    - name: controller
      ports:
        - containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  ingressClassName: nginx
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 80
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-ingress-controller-on-8080
  namespace: default
spec:
  podSelector:
    matchLabels:
      app: backend
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
      ports:
        - protocol: TCP
          port: 8080
`, {
      host: "api.example.com",
      path: "/",
    });

    expect(result.issues.some((issue) => issue.id.includes("networkpolicy-block"))).toBe(false);
    expect(result.summary.brokenFlows).toBe(0);
  });

  it("treats empty published endpoints as a broken chain even when matching pods are ready", () => {
    const result = analyze(`
apiVersion: v1
kind: Pod
metadata:
  name: backend-pod
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Endpoints
metadata:
  name: backend
  namespace: default
subsets: []
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 80
`, {
      host: "api.example.com",
      path: "/",
    });

    expect(result.issues.some((issue) => issue.id.includes("published-no-endpoints"))).toBe(true);
    expect(result.summary.brokenFlows).toBe(1);
  });

  it("warns instead of breaking when network policy blocks only part of the backend set", () => {
    const result = analyze(`
apiVersion: v1
kind: Namespace
metadata:
  name: ingress-nginx
  labels:
    kubernetes.io/metadata.name: ingress-nginx
---
apiVersion: v1
kind: Pod
metadata:
  name: ingress-controller
  namespace: ingress-nginx
  labels:
    app.kubernetes.io/name: ingress-nginx
    app.kubernetes.io/component: controller
spec:
  containers:
    - name: controller
      ports:
        - containerPort: 80
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-open
  namespace: default
  labels:
    app: backend
    shard: open
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend-blocked
  namespace: default
  labels:
    app: backend
    shard: blocked
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - port: 80
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  ingressClassName: nginx
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: backend
                port:
                  number: 80
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: block-one-backend
  namespace: default
spec:
  podSelector:
    matchLabels:
      shard: blocked
  policyTypes:
    - Ingress
`, {
      host: "api.example.com",
      path: "/",
    });

    const issue = result.issues.find((entry) => entry.id.includes("networkpolicy-block"));
    expect(issue?.severity).toBe("warning");
    expect(result.summary.brokenFlows).toBe(0);
    expect(result.summary.warningFlows).toBe(1);
  });

  it("uses explicit source pods for service-path network policy checks", () => {
    const result = analyze(`
apiVersion: v1
kind: Pod
metadata:
  name: frontend
  namespace: default
  labels:
    app: frontend
spec:
  containers:
    - name: curl
      ports:
        - containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: api
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: backend-ingress-deny
  namespace: default
spec:
  podSelector:
    matchLabels:
      app: backend
  policyTypes:
    - Ingress
`, {
      service: "default/backend",
      sourceNamespace: "default",
      sourceLabels: {
        app: "frontend",
      },
    });

    const issue = result.issues.find((entry) => entry.id.includes("networkpolicy-block"));
    expect(issue?.severity).toBe("critical");
    expect(issue?.evidence.some((line) => line.includes("default/frontend [app=frontend]"))).toBe(true);
    expect(result.summary.brokenFlows).toBe(1);
  });

  it("does not flag service-path network policy blocks when explicit sources are allowed", () => {
    const result = analyze(`
apiVersion: v1
kind: Pod
metadata:
  name: frontend
  namespace: default
  labels:
    app: frontend
spec:
  containers:
    - name: curl
      ports:
        - containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: backend
  namespace: default
  labels:
    app: backend
spec:
  containers:
    - name: api
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Service
metadata:
  name: backend
  namespace: default
spec:
  selector:
    app: backend
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: backend-ingress-allow-frontend
  namespace: default
spec:
  podSelector:
    matchLabels:
      app: backend
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: frontend
`, {
      service: "default/backend",
      sourceNamespace: "default",
      sourceLabels: {
        app: "frontend",
      },
    });

    expect(result.issues.some((entry) => entry.id.includes("networkpolicy-block"))).toBe(false);
    expect(result.summary.brokenFlows).toBe(0);
    expect(result.summary.warningFlows).toBe(0);
  });

  it("prefers exact ingress matches over prefix routes", () => {
    const result = analyze(`
apiVersion: v1
kind: Service
metadata:
  name: healthy
  namespace: default
spec:
  selector:
    app: healthy
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Pod
metadata:
  name: healthy-pod
  namespace: default
  labels:
    app: healthy
spec:
  containers:
    - name: app
      ports:
        - name: http
          containerPort: 8080
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  namespace: default
spec:
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: healthy
                port:
                  number: 80
          - path: /api
            pathType: Exact
            backend:
              service:
                name: missing
                port:
                  number: 80
`, {
      host: "api.example.com",
      path: "/api",
    });

    expect(result.flows).toHaveLength(1);
    expect(result.issues.some((issue) => issue.id.includes("missing-service"))).toBe(true);
  });

  it("handles a large mixed cluster with stable issue counts", () => {
    const fixture = buildStressFixture(80, 20);
    const result = analyzeCluster(normalizeCluster(fixture.objects));
    const counts = {
      "selector-mismatch": result.issues.filter((issue) => issue.id.endsWith(":selector-mismatch")).length,
      "missing-service-port": result.issues.filter((issue) => issue.id.endsWith(":missing-service-port")).length,
      "pods-not-ready": result.issues.filter((issue) => issue.id.endsWith(":pods-not-ready")).length,
      "port-mismatch": result.issues.filter((issue) => issue.id.endsWith(":port-mismatch")).length,
      "networkpolicy-block": result.issues.filter((issue) => issue.id.endsWith(":networkpolicy-block")).length,
      "missing-service": result.issues.filter((issue) => issue.id.endsWith(":missing-service")).length,
      "service-without-endpoints": result.issues.filter((issue) => issue.id.endsWith(":service-without-endpoints")).length,
      dns: result.issues.filter((issue) => issue.id.startsWith("dns:")).length,
    };

    expect(result.summary.flowsAnalyzed).toBe(fixture.expectations.flowsAnalyzed);
    expect(result.summary.brokenFlows).toBe(fixture.expectations.brokenFlows);
    expect(result.summary.warningFlows).toBe(fixture.expectations.warningFlows);
    expect(result.summary.issueCount).toBe(fixture.expectations.issueCount);
    expect(counts).toEqual(fixture.expectations.categoryCounts);
  });
});
