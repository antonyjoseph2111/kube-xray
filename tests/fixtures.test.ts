import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { analyzeCluster } from "../src/analysis.js";
import { normalizeCluster, parseClusterText } from "../src/parser.js";

async function analyzeFixture(name: string) {
  const input = await readFile(resolve("fixtures", name), "utf8");
  return analyzeCluster(normalizeCluster(parseClusterText(input)), {
    host: "shop.example.com",
    path: "/checkout",
  });
}

describe("real-life fixture acceptance", () => {
  it("diagnoses a production-shaped NetworkPolicy outage", async () => {
    const result = await analyzeFixture("real-life-checkout-outage.yaml");
    const issue = result.issues.find((entry) => entry.category === "networkpolicy");

    expect(result.summary.flowsAnalyzed).toBe(1);
    expect(result.summary.brokenFlows).toBe(1);
    expect(issue?.severity).toBe("critical");
    expect(issue?.title).toContain("NetworkPolicy blocks traffic");
    expect(issue?.evidence.join("\n")).toContain("checkout-api-default-deny");
  });

  it("reports the same request path as healthy after the policy fix", async () => {
    const result = await analyzeFixture("real-life-checkout-fixed.yaml");

    expect(result.summary.flowsAnalyzed).toBe(1);
    expect(result.summary.brokenFlows).toBe(0);
    expect(result.summary.warningFlows).toBe(0);
    expect(result.issues).toHaveLength(0);
  });
});
