#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";

import { Command } from "commander";

import { analyzeCluster } from "./analysis.js";
import { loadClusterObjects, normalizeCluster } from "./parser.js";
import { renderJson, renderMermaid, renderText } from "./render.js";
import { parseLabelsArgument } from "./utils.js";

const program = new Command();

program
  .name("kube-xray")
  .description("Reasoning-first Kubernetes request-path debugger")
  .version("0.1.0");

program
  .command("analyze")
  .description("Analyze cluster state and explain why a request path fails")
  .option("-i, --input <file>", "Path to a YAML or JSON cluster-state file. If omitted, stdin is used.")
  .option("--host <host>", "Request host to simulate")
  .option("--path <path>", "Request path to simulate")
  .option("--namespace <namespace>", "Limit analysis to one namespace")
  .option("--ingress <namespace/name>", "Analyze a specific ingress")
  .option("--service <namespace/name>", "Analyze a specific service")
  .option("--source-namespace <namespace>", "Namespace of the client or ingress-controller pod for NetworkPolicy analysis")
  .option("--source-labels <labels>", "Comma-separated labels used to identify source pods, e.g. app=ingress-nginx,component=controller")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (options) => {
    const objects = await loadClusterObjects(options.input);
    const cluster = normalizeCluster(objects);
    const result = analyzeCluster(cluster, {
      host: options.host,
      path: options.path,
      namespace: options.namespace,
      ingress: options.ingress,
      service: options.service,
      sourceNamespace: options.sourceNamespace,
      sourceLabels: parseLabelsArgument(options.sourceLabels),
    });

    const output = options.format === "json" ? renderJson(result) : renderText(result);
    process.stdout.write(`${output}\n`);
  });

program
  .command("graph")
  .description("Render the analyzed dependency graph as Mermaid or JSON")
  .option("-i, --input <file>", "Path to a YAML or JSON cluster-state file. If omitted, stdin is used.")
  .option("--host <host>", "Request host to simulate")
  .option("--path <path>", "Request path to simulate")
  .option("--namespace <namespace>", "Limit analysis to one namespace")
  .option("--ingress <namespace/name>", "Analyze a specific ingress")
  .option("--service <namespace/name>", "Analyze a specific service")
  .option("--source-namespace <namespace>", "Namespace of the client or ingress-controller pod for NetworkPolicy analysis")
  .option("--source-labels <labels>", "Comma-separated labels used to identify source pods")
  .option("--format <format>", "Output format: mermaid or json", "mermaid")
  .action(async (options) => {
    const objects = await loadClusterObjects(options.input);
    const cluster = normalizeCluster(objects);
    const result = analyzeCluster(cluster, {
      host: options.host,
      path: options.path,
      namespace: options.namespace,
      ingress: options.ingress,
      service: options.service,
      sourceNamespace: options.sourceNamespace,
      sourceLabels: parseLabelsArgument(options.sourceLabels),
    });

    const output = options.format === "json"
      ? renderJson(result.graph)
      : renderMermaid(result.graph);
    process.stdout.write(`${output}\n`);
  });

program
  .command("collect")
  .description("Collect cluster networking state with kubectl into a single YAML file")
  .option("-o, --output <file>", "Destination file", "cluster-state.yaml")
  .action(async (options) => {
    const namespaceResult = runKubectl(["get", "namespaces", "-o", "yaml"]);
    const workloadsResult = runKubectl([
      "get",
      "pods,services,endpoints,endpointslices.discovery.k8s.io,ingresses.networking.k8s.io,networkpolicies.networking.k8s.io",
      "-A",
      "-o",
      "yaml",
    ]);

    const content = `${namespaceResult.trim()}\n---\n${workloadsResult.trim()}\n`;
    await writeFile(options.output, content, "utf8");
    process.stdout.write(`Wrote cluster snapshot to ${options.output}\n`);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});

function runKubectl(args: string[]): string {
  const result = spawnSync("kubectl", args, {
    encoding: "utf8",
  });

  if (result.error) {
    throw new Error(`Failed to execute kubectl: ${result.error.message}`);
  }

  if (result.status !== 0) {
    throw new Error(result.stderr || `kubectl exited with status ${result.status}`);
  }

  return result.stdout;
}
