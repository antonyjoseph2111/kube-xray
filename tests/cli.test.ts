import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

describe("Kube XRay CLI", () => {
  it("analyzes every ingress route when no host or path is provided", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "kube-xray-cli-test-"));
    const inputPath = join(tempDir, "cluster.yaml");
    const yaml = `
apiVersion: v1
kind: Service
metadata:
  name: one
  namespace: default
spec:
  selector:
    app: one
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Pod
metadata:
  name: one-pod
  namespace: default
  labels:
    app: one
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
  name: two
  namespace: default
spec:
  selector:
    app: two
  ports:
    - port: 80
      targetPort: http
---
apiVersion: v1
kind: Pod
metadata:
  name: two-pod
  namespace: default
  labels:
    app: two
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
  name: one
  namespace: default
spec:
  rules:
    - host: one.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: one
                port:
                  number: 80
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: two
  namespace: default
spec:
  rules:
    - host: two.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: two
                port:
                  number: 80
`.trim();

    try {
      await writeFile(inputPath, `${yaml}\n`, "utf8");
      const tsxCli = resolve("node_modules", "tsx", "dist", "cli.mjs");
      const result = spawnSync(process.execPath, [tsxCli, "src/cli.ts", "analyze", "--input", inputPath, "--format", "json"], {
        cwd: resolve("."),
        encoding: "utf8",
      });

      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.summary.flowsAnalyzed).toBe(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
