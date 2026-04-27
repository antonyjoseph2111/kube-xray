import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";

import { analyzeCluster } from "../src/analysis.js";
import { normalizeCluster, parseClusterText } from "../src/parser.js";
import { buildStressFixture } from "../src/stress-fixture.js";

async function main(): Promise<void> {
  const fixture = buildStressFixture(80, 20);
  const tempDir = await mkdtemp(join(tmpdir(), "kube-xray-stress-"));
  const snapshotPath = join(tempDir, "synthetic-cluster.yaml");

  try {
    await writeFile(snapshotPath, `${fixture.yaml}\n`, "utf8");

    const parseStart = performance.now();
    const parsedObjects = parseClusterText(fixture.yaml);
    const parseMs = performance.now() - parseStart;

    const cluster = normalizeCluster(parsedObjects);
    const singleRun = analyzeCluster(cluster);
    verify(singleRun, fixture.expectations);

    const rounds = 25;
    const durations: number[] = [];
    for (let index = 0; index < rounds; index += 1) {
      const started = performance.now();
      const result = analyzeCluster(cluster);
      verify(result, fixture.expectations);
      durations.push(performance.now() - started);
    }

    const cliJson = runCli(snapshotPath, "json");
    verify(JSON.parse(cliJson), fixture.expectations);

    const cliText = runCli(snapshotPath, "text");
    if (!cliText.includes("Service default/app-1 has no matching Pods")) {
      throw new Error("CLI text output did not include the expected selector mismatch diagnosis.");
    }
    if (!cliText.includes("NetworkPolicy blocks traffic to Service default/app-5")) {
      throw new Error("CLI text output did not include the expected NetworkPolicy diagnosis.");
    }

    const averageMs = durations.reduce((sum, value) => sum + value, 0) / durations.length;
    const maxMs = Math.max(...durations);
    const minMs = Math.min(...durations);
    const heapMb = Math.round(process.memoryUsage().heapUsed / (1024 * 1024));

    process.stdout.write("Kube XRay stress test passed.\n");
    process.stdout.write(`Synthetic resources: ${cluster.objects.length} objects\n`);
    process.stdout.write(`Flows analyzed per run: ${singleRun.summary.flowsAnalyzed}\n`);
    process.stdout.write(`Issues detected per run: ${singleRun.summary.issueCount}\n`);
    process.stdout.write(`Parser time: ${parseMs.toFixed(1)} ms\n`);
    process.stdout.write(`Analyzer time over ${rounds} runs: avg ${averageMs.toFixed(1)} ms, min ${minMs.toFixed(1)} ms, max ${maxMs.toFixed(1)} ms\n`);
    process.stdout.write(`Heap used after stress run: ${heapMb} MB\n`);
    process.stdout.write(`Snapshot file used for CLI smoke test: ${snapshotPath}\n`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function runCli(inputPath: string, format: "text" | "json"): string {
  const cwd = resolve(".");
  const tsxCli = resolve(cwd, "node_modules", "tsx", "dist", "cli.mjs");

  const result = spawnSync(process.execPath, [tsxCli, "src/cli.ts", "analyze", "--input", inputPath, "--format", format], {
    cwd,
    encoding: "utf8",
  });

  if (result.error) {
    throw new Error(`Failed to execute CLI: ${result.error.message}`);
  }

  if (result.status !== 0) {
    throw new Error(result.stderr || `CLI exited with status ${result.status}`);
  }

  return result.stdout;
}

function verify(
  result: {
    summary: {
      flowsAnalyzed: number;
      brokenFlows: number;
      warningFlows: number;
      issueCount: number;
    };
    issues: Array<{ id: string }>;
  },
  expectations: ReturnType<typeof buildStressFixture>["expectations"],
): void {
  const actual = {
    flowsAnalyzed: result.summary.flowsAnalyzed,
    brokenFlows: result.summary.brokenFlows,
    warningFlows: result.summary.warningFlows,
    issueCount: result.summary.issueCount,
  };

  for (const [key, expected] of Object.entries(expectations)) {
    if (key === "categoryCounts") {
      continue;
    }

    const actualValue = actual[key as keyof typeof actual];
    if (actualValue !== expected) {
      throw new Error(`Expected ${key}=${expected}, received ${actualValue}`);
    }
  }

  for (const [prefix, expected] of Object.entries(expectations.categoryCounts)) {
    const count = result.issues.filter((issue) => issueMatchesCategory(issue.id, prefix)).length;
    if (count !== expected) {
      throw new Error(`Expected ${expected} issues for category '${prefix}', received ${count}`);
    }
  }
}

function issueMatchesCategory(issueId: string, category: string): boolean {
  if (category === "dns") {
    return issueId.startsWith("dns:");
  }

  return issueId.endsWith(`:${category}`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
