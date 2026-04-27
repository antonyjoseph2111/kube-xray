import type { AnalysisResult, GraphModel } from "./types.js";

export function renderText(result: AnalysisResult): string {
  const lines: string[] = [];
  const resources = result.summary.resources;

  lines.push("Kube XRay");
  lines.push(`Resources: ${resources.namespaces} namespaces, ${resources.pods} pods, ${resources.services} services, ${resources.ingresses} ingresses, ${resources.endpoints} endpoint objects, ${resources.networkPolicies} network policies`);
  lines.push(`Flows analyzed: ${result.summary.flowsAnalyzed} (${result.summary.brokenFlows} broken, ${result.summary.warningFlows} warning)`);
  lines.push("");

  if (result.flows.length > 0) {
    lines.push("Flows");
    for (const flow of result.flows) {
      lines.push(`- ${flow.description} [${flow.status}]`);
      lines.push(`  Chain: ${flow.chain.map((node) => `${node.kind}:${node.label}`).join(" -> ")}`);
    }
    lines.push("");
  }

  if (result.issues.length === 0) {
    lines.push("No obvious flow break was detected in the loaded cluster state.");
    return lines.join("\n");
  }

  lines.push("Issues");
  for (const entry of result.issues) {
    lines.push(`- ${entry.title} [${entry.severity}, ${entry.confidence}]`);
    lines.push(`  What: ${entry.broken}`);
    lines.push(`  Why: ${entry.why}`);
    lines.push(`  Where: ${entry.where}`);
    lines.push(`  Fix: ${entry.fix}`);
    if (entry.evidence.length > 0) {
      lines.push(`  Evidence: ${entry.evidence.join(" | ")}`);
    }
  }

  return lines.join("\n");
}

export function renderJson(result: unknown): string {
  return JSON.stringify(result, null, 2);
}

export function renderMermaid(graph: GraphModel): string {
  const lines: string[] = ["graph LR"];

  for (const node of graph.nodes) {
    const label = escapeMermaid(`${node.kind}\\n${node.label}`);
    lines.push(`  ${sanitizeId(node.id)}["${label}"]`);
  }

  for (const edge of graph.edges) {
    const label = edge.label ? `|${escapeMermaid(edge.label)}|` : "";
    lines.push(`  ${sanitizeId(edge.from)} -->${label} ${sanitizeId(edge.to)}`);
  }

  const statusGroups = {
    broken: graph.nodes.filter((node) => node.status === "broken").map((node) => sanitizeId(node.id)),
    warning: graph.nodes.filter((node) => node.status === "warning").map((node) => sanitizeId(node.id)),
  };

  if (statusGroups.broken.length > 0) {
    lines.push(`  class ${statusGroups.broken.join(",")} broken`);
  }

  if (statusGroups.warning.length > 0) {
    lines.push(`  class ${statusGroups.warning.join(",")} warning`);
  }

  lines.push("  classDef broken fill:#fee2e2,stroke:#dc2626,color:#991b1b");
  lines.push("  classDef warning fill:#fef3c7,stroke:#d97706,color:#92400e");

  return lines.join("\n");
}

function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/g, "_");
}

function escapeMermaid(value: string): string {
  return value.replace(/"/g, '\\"');
}
