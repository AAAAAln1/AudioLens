import { describe, expect, it } from "vitest";
import { buildAdjustments, runCritiqueLoop } from "../../../src/core/agent/critic";
import { evaluateResult } from "../../../src/core/agent/evaluator";
import { measurementFixture } from "./measurement-fixture";

const TARGET = { targetLufs: -16, targetTruePeakDbtp: -1 };

describe("Agent 客观评审器", () => {
  it("良好处理结果通过", () => {
    const before = measurementFixture();
    const after = measurementFixture({ mudDb: 2, harshDb: 2, lufs: -16 });
    const report = evaluateResult(before, after, TARGET);
    expect(report.pass).toBe(true);
    expect(report.score).toBeGreaterThan(0.8);
    expect(report.confidence).toBeGreaterThan(0.8);
  });

  it("真峰值超限或新增削波必定不通过", () => {
    const before = measurementFixture();
    const peak = evaluateResult(before, measurementFixture({ truePeakDbtp: 0 }), TARGET);
    expect(peak.pass).toBe(false);
    expect(peak.issues.some((issue) => issue.code === "TRUE_PEAK_OVER")).toBe(true);
    const clipping = evaluateResult(
      before,
      measurementFixture({ clipping: { count: 5, longestRun: 2, ratio: 0.01 } }),
      TARGET,
    );
    expect(clipping.pass).toBe(false);
    expect(clipping.issues.some((issue) => issue.code === "CLIPPING_ADDED")).toBe(true);
  });

  it("失败项超过 2 个时不通过且分数受限", () => {
    const before = measurementFixture();
    const after = measurementFixture({
      lufs: -20,
      lra: 4,
      mudDb: 9,
      correlation: 0.5,
      crestDb: 8,
      stereoBand: {
        low: { correlation: 0.5, widthDb: -6, monoLossDb: 2, phaseRisk: true },
        mid: { correlation: 0.5, widthDb: -6, monoLossDb: 2, phaseRisk: true },
        high: { correlation: 0.5, widthDb: -6, monoLossDb: 2, phaseRisk: true },
        monoLossDb: 2,
      },
    });
    const report = evaluateResult(before, after, TARGET);
    expect(report.pass).toBe(false);
    expect(report.issues.length).toBeGreaterThan(2);
    expect(report.score).toBeGreaterThanOrEqual(0);
    expect(report.score).toBeLessThanOrEqual(1);
  });
});

describe("Agent 自评与调整", () => {
  it("调整幅度不超过参数范围的 20%", () => {
    const report = evaluateResult(measurementFixture(), measurementFixture({ lufs: -20 }), TARGET);
    const adjustments = buildAdjustments(report, {
      "loudness.targetLufs": { value: -16, source: "default", reason: null },
    });
    const loudness = adjustments.find((entry) => entry.paramKey === "loudness.targetLufs");
    expect(loudness).toBeDefined();
    if (loudness) {
      const from = Number(loudness.from);
      const to = Number(loudness.to);
      expect(Math.abs(to - from)).toBeLessThanOrEqual(36 * 0.2 + 1e-9);
    }
  });

  it("自评循环在评审通过时收敛，否则最多 4 轮", () => {
    let calls = 0;
    const outcome = runCritiqueLoop({
      params: { "loudness.targetLufs": { value: -16, source: "default", reason: null } },
      maxRounds: 4,
      evaluate: () => {
        calls += 1;
        return {
          pass: calls >= 2,
          score: calls >= 2 ? 0.9 : 0.4,
          issues:
            calls >= 2 ? [] : [{ code: "LUFS_MISS", metric: "lufs", value: -20, threshold: -16, message: "响度偏差" }],
          adjustments: [],
          confidence: 0.8,
        };
      },
    });
    expect(outcome.converged).toBe(true);
    expect(outcome.rounds).toBeLessThanOrEqual(4);
  });
});
