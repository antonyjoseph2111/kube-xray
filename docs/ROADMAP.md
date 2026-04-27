# Production Roadmap

Kube XRay is a validated working prototype. This roadmap turns it into a production-grade developer tool.

## Reliability

- Maintain incident fixtures for every supported failure class.
- Add live-cluster smoke tests for k3s or kind.
- Keep analyzer output deterministic so CI can compare expected root causes.
- Treat false positives on healthy snapshots as release blockers.

## Kubernetes Coverage

- Support Gateway API routes.
- Improve ExternalName and selectorless Service explanations.
- Add support for multi-namespace ingress-controller deployments.
- Model NetworkPolicy egress for app-to-app calls, not only DNS risks.
- Detect common IngressClass and controller mismatch cases.

## Product Experience

- Add `kube-xray doctor` for environment checks.
- Add `kube-xray explain --issue <id>` for deeper remediation.
- Add an optional static HTML graph report.
- Provide copy-paste `kubectl patch` suggestions where safe.

## Distribution

- Publish signed GitHub releases.
- Publish npm package with the compiled CLI.
- Add Homebrew/Scoop install metadata.
- Add CI on pull requests and release builds.

## Trust

- Document known limits clearly.
- Include anonymized real-world incident case studies.
- Prefer high-confidence root causes over noisy dashboards.
