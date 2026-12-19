import { describe, expect, it } from "vitest";
import { runEvalSet } from "../../../src/core/agent/eval-set";

describe("Agent 评估集", () => {
  it("20 个场景全部达标", async () => {
    const report = await runEvalSet();
    expect(report.scenarios).toHaveLength(20);
    expect(report.metrics.intentAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(report.metrics.schemaValidity).toBe(1);
    expect(report.metrics.maxPlanSteps).toBeLessThanOrEqual(8);
    expect(report.metrics.convergenceRate).toBeGreaterThanOrEqual(0.8);
    expect(report.metrics.regressionRate).toBeLessThanOrEqual(0.05);
    expect(report.metrics.explanationFidelity).toBeGreaterThanOrEqual(0.9);
    expect(report.metrics.approvalInterception).toBe(1);
    expect(report.pass).toBe(true);
  });
});
