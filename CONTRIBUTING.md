# Contributing

Kube XRay is built around one product promise: explain why a Kubernetes request path fails.

## Development

Install dependencies:

```bash
npm ci
```

Run the full gate:

```bash
npm run verify
```

## Adding A New Diagnosis

Every new failure class should include:

- a focused analyzer test
- a realistic fixture when possible
- clear `What`, `Why`, `Where`, and `Fix` output
- low false-positive risk on healthy snapshots

## Acceptance Bar

A diagnosis is production-worthy when it:

- identifies the failing layer
- points to the concrete Kubernetes relationship that broke
- names the relevant resources
- suggests a specific remediation
- stays quiet on the corresponding fixed fixture
