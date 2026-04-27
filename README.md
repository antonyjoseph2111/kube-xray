# Kube XRay

Kube XRay is a reasoning-first Kubernetes debugger for answering one question:

```text
Why is my Kubernetes application not working?
```

It is not a monitoring dashboard. It ingests Kubernetes cluster state, reconstructs the hidden request path, detects where the chain breaks, and explains the root cause in developer language.

```text
User -> Ingress -> Service -> EndpointSlice/Endpoints -> Pod -> ContainerPort
```

## Why This Exists

Kubernetes failures are often silent and indirect. A cluster can show healthy-looking resources while traffic still fails:

- Pods are `Running`
- Services exist
- Ingress rules exist
- EndpointSlices exist
- no obvious error is printed

The break is usually hidden in relationships: labels, selectors, named ports, readiness, EndpointSlices, Ingress rules, and NetworkPolicies. Kube XRay makes that invisible dependency graph explicit and explains the failure.

## What It Detects

- Service selectors that match no Pods
- Ingress backends that point to missing Services
- Ingress rules that reference missing Service ports
- Services with no ready endpoints
- Selectorless Services without manual endpoints
- named `targetPort` mismatches
- Pods selected by a Service but not Ready
- NetworkPolicies that block ingress traffic to backend Pods
- egress policies that are likely to break cluster DNS
- healthy paths, so fixed states do not keep producing noise

## Install

```bash
npm install
npm run build
```

Run from source during development:

```bash
npm run analyze -- --input fixtures/demo-broken-stack.yaml --host api.example.com --path /
```

Run the compiled CLI:

```bash
node dist/cli.js analyze --input fixtures/demo-broken-stack.yaml --host api.example.com --path /
```

## Live Cluster Workflow

Collect state from the current `kubectl` context:

```bash
npm run collect -- --output cluster-state.yaml
```

Analyze all known routes and Services:

```bash
npm run analyze -- --input cluster-state.yaml
```

Analyze one failing request:

```bash
npm run analyze -- --input cluster-state.yaml --host shop.example.com --path /checkout
```

Render a Mermaid dependency graph:

```bash
npm run graph -- --input cluster-state.yaml --host shop.example.com --path /checkout
```

## Real-Life Incident Example

This fixture mirrors a common production outage: Ingress, Service, EndpointSlice, Ready Pod, and container port all exist, but a NetworkPolicy silently blocks traffic.

```bash
npm run analyze -- --input fixtures/real-life-checkout-outage.yaml --host shop.example.com --path /checkout
```

Expected diagnosis:

```text
NetworkPolicy blocks traffic to Service app-prod/checkout-api [critical, high]
What: Selected backend Pods are isolated by NetworkPolicy, and none of the detected source Pods are allowed to connect to the backend Pod ports 8080/http.
Where: Ingress app-prod/public-checkout -> Service app-prod/checkout-api -> Pod network policy
Fix: Add an ingress rule that allows traffic from the source namespace/pod labels to the backend Pod ports 8080/http.
```

The fixed fixture should be clean:

```bash
npm run analyze -- --input fixtures/real-life-checkout-fixed.yaml --host shop.example.com --path /checkout
```

Expected result:

```text
No obvious flow break was detected in the loaded cluster state.
```

## Verification

Run the full local gate:

```bash
npm run verify
```

This runs:

- TypeScript build
- unit and acceptance tests
- synthetic stress test

Current coverage includes a live-validated k3s incident scenario. See [docs/LIVE_TEST.md](docs/LIVE_TEST.md) for the live Kubernetes proof path.

## Output Formats

Text:

```bash
npm run analyze -- --input cluster-state.yaml --host shop.example.com --path /checkout
```

JSON:

```bash
npm run analyze -- --input cluster-state.yaml --host shop.example.com --path /checkout --format json
```

Mermaid graph:

```bash
npm run graph -- --input cluster-state.yaml --host shop.example.com --path /checkout
```

## Design Principles

- Explain root causes, not raw YAML.
- Prefer high-confidence diagnoses over noisy dashboards.
- Show where the request chain breaks.
- Give an actionable fix suggestion.
- Keep analysis deterministic and testable.

## Known Limits

Kube XRay reasons from cluster state. It does not yet inspect live packets, application logs, cloud load balancer configuration, node-level CNI failures, TLS certificate validity, or Ingress controller runtime logs.

Some findings are necessarily confidence-ranked. For example, missing declared `containerPort` can be suspicious, but Kubernetes can still route to numeric ports that are not declared in the Pod spec.

## Roadmap

See [docs/ROADMAP.md](docs/ROADMAP.md).
