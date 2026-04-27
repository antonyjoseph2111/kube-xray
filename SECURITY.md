# Security Policy

Kube XRay analyzes Kubernetes cluster state. Snapshot files can contain sensitive data such as internal IPs, namespace names, labels, workload names, and routing details.

## Handling Cluster Snapshots

- Do not commit raw production cluster snapshots.
- Redact sensitive namespaces, labels, and internal hostnames before sharing.
- Keep kubeconfig files out of the repository.
- Prefer minimal incident snapshots when opening issues.

The repository `.gitignore` excludes common generated snapshot and kubeconfig filenames.

## Reporting A Vulnerability

Open a private security report through GitHub if available, or contact the repository owner directly before publishing details.

Please include:

- affected version or commit
- input shape that triggers the issue
- expected behavior
- actual behavior
- whether the issue exposes sensitive cluster data
