/**
 * 自评调整：边界、缺失键与循环停止条件。
 */
import { describe, expect, it } from "vitest";
import { applyAdjustments, buildAdjustments, runCritiqueLoop } from "../../../src/core/agent/critic";
import type { EvaluationReport } from "../../../src/core/agent/types";

/**
 * 构造评审报告。
 *
 * @param codes 问题码
 * @param score 分数
 * @param pass 是否通过
 * @returns 报告
 */
function report(codes: string[], score = 0.5, pass = false): EvaluationReport {
  return {
    pass,
    score,
    issues: codes.map((code) => ({ code, metric: "x", value: 0, threshold: 0, message: code })),
    adjustments: [],
    confidence: 0.5,
  };
}

describe("自评调整边界", () => {
  it("动态范围与削波问题生成有界调整", () => {
    const adjustments = buildAdjustments(report(["LRA_LOSS", "CLIPPING_ADDED"]), {
      "dynamics.maxBoostDb": { value: 4, source: "default", reason: null },
      "peak.softClipCeiling": { value: 0.95, source: "default", reason: null },
    });
    expect(adjustments.find((entry) => entry.paramKey === "dynamics.maxBoostDb")?.to).toBe(3);
    expect(adjustments.find((entry) => entry.paramKey === "peak.softClipCeiling")?.to).toBeCloseTo(0.93, 6);
  });

  it("已到边界或类型不匹配时不生成调整", () => {
    const atMin = buildAdjustments(report(["LRA_LOSS"]), {
      "dynamics.maxBoostDb": { value: 0, source: "default", reason: null },
    });
    expect(atMin).toEqual([]);
    const alreadyOn = buildAdjustments(report(["DC_ADDED"]), {
      "peak.dcRemoval": { value: true, source: "default", reason: null },
    });
    expect(alreadyOn).toEqual([]);
    const missing = buildAdjustments(report(["DC_ADDED", "NOISE_FLOOR_RISE"]), {});
    expect(missing).toEqual([]);
  });

  it("applyAdjustments 跳过不存在的参数键", () => {
    const params = { "loudness.targetLufs": { value: -16, source: "default" as const, reason: null } };
    const next = applyAdjustments(params, [
      { paramKey: "missing.key", from: 0, to: 1, reason: "x" },
      { paramKey: "loudness.targetLufs", from: -16, to: -15, reason: "响度" },
    ]);
    expect(next["loudness.targetLufs"]?.value).toBe(-15);
    expect(next["missing.key"]).toBeUndefined();
    expect(params["loudness.targetLufs"]?.value).toBe(-16);
  });

  it("循环在连续无提升时停止", () => {
    let calls = 0;
    const outcome = runCritiqueLoop({
      params: { "loudness.targetLufs": { value: -20, source: "default", reason: null } },
      evaluate: () => {
        calls += 1;
        return {
          ...report([], 0.4 - calls * 0.1),
          issues: [{ code: "LUFS_MISS", metric: "lufs", value: -20, threshold: -16, message: "响度不足" }],
        };
      },
    });
    expect(outcome.converged).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(4);
  });

  it("maxRounds 被限制在 1–4，首轮通过时轮次为 0", () => {
    let calls = 0;
    const passed = runCritiqueLoop({
      params: {},
      maxRounds: 0,
      evaluate: () => {
        calls += 1;
        return report([], 1, true);
      },
    });
    expect(passed.converged).toBe(true);
    expect(passed.rounds).toBe(0);
    expect(calls).toBe(1);
    let many = 0;
    const capped = runCritiqueLoop({
      params: {},
      maxRounds: 9,
      evaluate: () => {
        many += 1;
        return report([], 0.5);
      },
    });
    expect(capped.converged).toBe(false);
    expect(many).toBeLessThanOrEqual(2);
  });
});
