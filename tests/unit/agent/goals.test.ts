import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import { setValue } from "../../../src/core/params/store";
import type { AgentIntent } from "../../../src/core/agent/types";
import {
  evaluationScore,
  evaluateGoal,
  metricSnapshot,
  proposeIterationPatch,
  resolveGoal,
} from "../../../src/core/agent/goals";
import { measurementFixture } from "./measurement-fixture";

/**
 * 构造意图。
 *
 * @param text 用户原文
 * @param target 音色
 * @returns 意图
 */
function intent(text: string, target: AgentIntent["target"] = "clarity"): AgentIntent {
  return {
    goal: "repair",
    target,
    constraints: [],
    scope: "full",
    sectionId: null,
    rangeStartSample: null,
    rangeEndSample: null,
    referenceId: null,
    userText: text,
  };
}

describe("Agent 目标模型", () => {
  it("意图映射为可度量目标", () => {
    const params = createDefaultState();
    expect(resolveGoal(intent("让声音更响一点", "loudness"), params).type).toBe("loudness");
    expect(resolveGoal(intent("更清晰", "clarity"), params).type).toBe("clarity");
    expect(resolveGoal(intent("降噪", "naturalness"), params).type).toBe("noise");
    expect(resolveGoal(intent("广播播出", "loudness"), params).type).toBe("broadcast");
    expect(resolveGoal(intent("让声音更好听", "naturalness"), params).measurable).toBe(false);
  });

  it("响度目标：达标 / 未达标 / 安全约束失败", () => {
    const goal = {
      ...resolveGoal(intent("响度到 -16 LUFS", "loudness"), createDefaultState()),
      target: { lufs: -16, truePeakDbtp: -1 },
    };
    const met = evaluateGoal(
      goal,
      measurementFixture({ lufs: -24, truePeakDbtp: -2 }),
      measurementFixture({ lufs: -16, truePeakDbtp: -1.2 }),
      "txn-1",
      0,
    );
    expect(met.success).toBe("met");
    expect(met.metrics.find((metric) => metric.metric === "lufs")?.passed).toBe(true);
    const notMet = evaluateGoal(goal, measurementFixture({ lufs: -24 }), measurementFixture({ lufs: -20 }), "txn-2", 0);
    expect(notMet.success).not.toBe("met");
    const clipped = evaluateGoal(
      goal,
      measurementFixture({ lufs: -24, clipping: { count: 0, longestRun: 0, ratio: 0 } }),
      measurementFixture({ lufs: -16, clipping: { count: 10, longestRun: 4, ratio: 0.01 } }),
      "txn-3",
      0,
    );
    expect(clipped.success).toBe("not_met");
    expect(clipped.guardrails.find((entry) => entry.name === "no_clipping")?.passed).toBe(false);
  });

  it("清晰度与降噪目标依据指标下降/提升判断", () => {
    const clarity = {
      ...resolveGoal(intent("更清晰", "clarity"), createDefaultState()),
    };
    const clarityMet = evaluateGoal(
      clarity,
      measurementFixture({ mudDb: 8, harshDb: 6 }),
      measurementFixture({ mudDb: 6, harshDb: 4 }),
      "txn-4",
      0,
    );
    expect(clarityMet.success).toBe("met");
    const noise = resolveGoal(intent("降噪", "naturalness"), createDefaultState());
    const noiseMet = evaluateGoal(
      noise,
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 30, noiseFloorDb: -60 } }),
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 35, noiseFloorDb: -66 } }),
      "txn-5",
      0,
    );
    expect(noiseMet.success).toBe("met");
  });

  it("评估分数与迭代补丁有界", () => {
    const goal = resolveGoal(intent("更响", "loudness"), createDefaultState());
    const evaluation = evaluateGoal(
      goal,
      measurementFixture({ lufs: -24 }),
      measurementFixture({ lufs: -20 }),
      "txn-6",
      0,
    );
    expect(evaluationScore(evaluation)).toBeGreaterThan(0);
    expect(evaluationScore(evaluation)).toBeLessThanOrEqual(1);
    let params = createDefaultState();
    params = setValue(params, "loudness.targetLufs", -16);
    const patch = proposeIterationPatch(evaluation, params);
    const target = patch["loudness.targetLufs"];
    expect(typeof target === "number" || target === undefined).toBe(true);
    if (typeof target === "number") {
      expect(target).toBeGreaterThanOrEqual(-40);
      expect(target).toBeLessThanOrEqual(0);
    }
    const snapshot = metricSnapshot(measurementFixture());
    expect(snapshot["lufs"]).toBe(-16);
  });
});
