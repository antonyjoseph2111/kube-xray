# Live Kubernetes Test

This project has a live validation path for proving that Kube XRay is useful against a real Kubernetes API, not only static fixtures.

The tested incident shape is:

```text
User -> Ingress -> Service -> EndpointSlice -> Ready Pod -> ContainerPort
```

The outage is caused by a silent `NetworkPolicy` block. All ordinary resources look healthy, but traffic from the ingress-controller source Pod cannot reach the backend Pod.

## WSL k3s Setup

On Windows, a Docker-free path is to run `k3s` inside Ubuntu WSL:

```powershell
wsl -d Ubuntu-24.04 -u root -- bash -lc "curl -sfL https://get.k3s.io | INSTALL_K3S_EXEC='--write-kubeconfig-mode=644 --disable=traefik' sh -"
```

Wait for the node:

```powershell
wsl -d Ubuntu-24.04 -u root -- kubectl get nodes
```

## Deploy The Incident

Apply the production-shaped outage fixture:

```powershell
wsl -d Ubuntu-24.04 -u root -- kubectl apply -f /mnt/c/Users/Antony\ Joseph/Documents/pro3/fixtures/real-life-checkout-outage.yaml
```

Collect the live cluster state:

```powershell
wsl -d Ubuntu-24.04 -u root -- bash -lc 'kubectl get namespaces -o yaml > /mnt/c/Users/Antony\ Joseph/Documents/pro3/cluster-state-live.yaml; echo --- >> /mnt/c/Users/Antony\ Joseph/Documents/pro3/cluster-state-live.yaml; kubectl get pods,services,endpoints,endpointslices.discovery.k8s.io,ingresses.networking.k8s.io,networkpolicies.networking.k8s.io -A -o yaml >> /mnt/c/Users/Antony\ Joseph/Documents/pro3/cluster-state-live.yaml'
```

Analyze it:

```powershell
npm run analyze -- --input cluster-state-live.yaml --host shop.example.com --path /checkout
```

Expected result:

```text
NetworkPolicy blocks traffic to Service app-prod/checkout-api [critical, high]
```

## Apply The Fix

```powershell
wsl -d Ubuntu-24.04 -u root -- kubectl apply -f /mnt/c/Users/Antony\ Joseph/Documents/pro3/fixtures/real-life-checkout-fixed.yaml
```

Collect and analyze again. Expected result:

```text
No obvious flow break was detected in the loaded cluster state.
```

## Stop k3s

```powershell
wsl -d Ubuntu-24.04 -u root -- systemctl stop k3s
```
