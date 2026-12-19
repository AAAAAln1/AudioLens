import { describe, expect, it } from "vitest";
import { buildAdjustments, runCritiqueLoop } from "../../../src/core/agent/critic";
import { evaluateResult } from "../../../src/core/agent/evaluator";
import { measurementFixture } from "./measurement-fixture";

const TARGET = { targetLufs: -16, targetTruePeakDbtp: -1 };

describe("评审器补充分支", () => {
  it("相关度下降、DC、噪声、瞬态与参考变差被识别", () => {
    const before = measurementFixture();
    const after = measurementFixture({
      correlation: 0.7,
      dcOffset: { left: 0.01, right: 0, maxAbs: 0.01 },
      repair: { ...before.repair, noiseFloorDb: -50 },
      crestDb: 10,
      bands: before.bands.map((band) => ({ ...band, deviationDb: 6 })),
    });
    const report = evaluateResult(before, after, TARGET);
    const codes = report.issues.map((issue) => issue.code);
    expect(codes).toContain("CORRELATION_DROP");
    expect(codes).toContain("DC_ADDED");
    expect(codes).toContain("NOISE_FLOOR_RISE");
    expect(codes).toContain("TRANSIENT_LOSS");
    expect(codes).toContain("REFERENCE_WORSE");
    expect(report.pass).toBe(false);
  });

  it("目标之外的静音与无问题输入返回高置信度", () => {
    const before = measurementFixture({ mudDb: 0, harshDb: 0 });
    const after = measurementFixture({ mudDb: 0, harshDb: 0 });
    const report = evaluateResult(before, after, TARGET);
    expect(report.pass).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.confidence).toBe(1);
  });
});

describe("自评调整补充分支", () => {
  it("布尔与收窄类调整生效", () => {
    const report = evaluateResult(
      measurementFixture(),
      measurementFixture({
        correlation: 0.7,
        dcOffset: { left: 0.01, right: 0, maxAbs: 0.01 },
        repair: { ...measurementFixture().repair, noiseFloorDb: -50 },
        crestDb: 10,
        stereoBand: {
          low: { correlation: 0.9, widthDb: -6, monoLossDb: 2, phaseRisk: false },
          mid: { correlation: 0.9, widthDb: -6, monoLossDb: 2, phaseRisk: false },
          high: { correlation: 0.9, widthDb: -6, monoLossDb: 2, phaseRisk: false },
          monoLossDb: 2,
        },
      }),
      TARGET,
    );
    const reportWithReference = {
      ...report,
      issues: [...report.issues, { code: "REFERENCE_WORSE", metric: "x", value: 1, threshold: 0, message: "参考变差" }],
    };
    const adjustments = buildAdjustments(reportWithReference, {
      "loudness.targetLufs": { value: -16, source: "default", reason: null },
      "peak.dcRemoval": { value: false, source: "default", reason: null },
      "denoise.enabled": { value: false, source: "default", reason: null },
      "transient.enabled": { value: false, source: "default", reason: null },
      "reference.enabled": { value: true, source: "default", reason: null },
      "stereo.width": { value: 120, source: "default", reason: null },
      "peak.softClipCeiling": { value: 0.95, source: "default", reason: null },
    });
    const keys = adjustments.map((entry) => entry.paramKey);
    expect(keys).toContain("peak.dcRemoval");
    expect(keys).toContain("denoise.enabled");
    expect(keys).toContain("transient.enabled");
    expect(keys).toContain("reference.enabled");
  });

  it("无调整或无提升时循环停止，最多 4 轮", () => {
    let calls = 0;
    const outcome = runCritiqueLoop({
      params: {},
      maxRounds: 4,
      evaluate: () => {
        calls += 1;
        return {
          pass: false,
          score: 0.3,
          issues: [{ code: "LUFS_MISS", metric: "lufs", value: -20, threshold: -16, message: "x" }],
          adjustments: [],
          confidence: 0.5,
        };
      },
    });
    expect(outcome.converged).toBe(false);
    expect(calls).toBeLessThanOrEqual(4);
  });
});
