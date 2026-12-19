/**
 * Agent 迭代参数建议：各目标机制、边界与缺省字段。
 */
import { describe, expect, it } from "vitest";
import { proposeIterationPatch } from "../../../src/core/agent/goals-iteration";
import type { AgentEvaluation, AgentGoalType, AgentMetricDelta } from "../../../src/core/agent/types";
import { createDefaultState } from "../../../src/core/params/defaults";
import { PARAM_SCHEMA_MAP } from "../../../src/core/params/schema/index";
import type { ParamState } from "../../../src/core/params/types";

/**
 * 构造指标对比。
 *
 * @param metric 指标名
 * @param after 处理后
 * @param passed 是否通过
 * @param target 目标
 * @returns 指标
 */
function delta(metric: string, after: number, passed: boolean, target: number | null = null): AgentMetricDelta {
  return { metric, before: after, after, delta: 0, target, tolerance: null, passed };
}

/**
 * 构造评估结果。
 *
 * @param type 目标类型
 * @param metrics 指标
 * @returns 评估
 */
function evaluation(type: AgentGoalType, metrics: readonly AgentMetricDelta[]): AgentEvaluation {
  return {
    transactionId: "txn-1",
    goal: {
      type,
      target: {},
      tolerance: {},
      constraints: [],
      priority: "primary",
      userText: "测试",
      measurable: true,
    },
    before: {},
    after: {},
    delta: {},
    success: "partial",
    confidence: 0.5,
    reasons: [],
    metrics,
    guardrails: [],
    iteration: 0,
    evaluatedAt: "2026-12-11T00:00:00.000Z",
  };
}

/**
 * 写入原始参数值（跳过校验，用于构造边界）。
 *
 * @param base 参数
 * @param key 键
 * @param value 值
 * @returns 新参数
 */
function withValue(base: ParamState, key: string, value: unknown): ParamState {
  return { ...base, [key]: { value, source: "user", reason: null } };
}

describe("proposeIterationPatch", () => {
  it("响度目标：抬高目标响度、降低真峰值上限并收敛动态", () => {
    const patch = proposeIterationPatch(
      evaluation("loudness", [
        delta("lufs", -20, false, -14),
        delta("truePeakDbtp", -0.5, false, -1),
        delta("lra", 4, false, 8),
      ]),
      createDefaultState(),
    );
    const lufs = patch["loudness.targetLufs"];
    expect(typeof lufs).toBe("number");
    expect(lufs as number).toBeGreaterThan(-16);
    expect(lufs as number).toBeLessThanOrEqual(PARAM_SCHEMA_MAP["loudness.targetLufs"]?.max ?? -8);
    const tp = patch["loudness.targetTruePeakDbtp"];
    expect(typeof tp).toBe("number");
    expect(tp as number).toBeLessThan(-1);
    const boost = patch["dynamics.maxBoostDb"];
    expect(typeof boost).toBe("number");
    expect(boost as number).toBeLessThan(4);
  });

  it("目标已到上限时不再生成响度补丁", () => {
    const max = PARAM_SCHEMA_MAP["loudness.targetLufs"]?.max ?? -8;
    const params = withValue(createDefaultState(), "loudness.targetLufs", max);
    const patch = proposeIterationPatch(evaluation("broadcast", [delta("lufs", -20, false, -14)]), params);
    expect(patch["loudness.targetLufs"]).toBeUndefined();
  });

  it("响度指标无目标或参数非数字时不生成补丁", () => {
    const patch = proposeIterationPatch(
      evaluation("loudness", [delta("lufs", -20, false, null)]),
      createDefaultState(),
    );
    expect(patch).toEqual({});
    const params = withValue(createDefaultState(), "loudness.targetLufs", "loud");
    const patch2 = proposeIterationPatch(evaluation("loudness", [delta("lufs", -20, false, -14)]), params);
    expect(patch2["loudness.targetLufs"]).toBeUndefined();
  });

  it("清晰度目标：Mud 提高 EQ 步长，Harsh 启用去齿音并加大衰减", () => {
    const patch = proposeIterationPatch(
      evaluation("clarity", [delta("mudDb", 10, false, 6), delta("harshDb", 8, false, 5)]),
      createDefaultState(),
    );
    expect(patch["eq.step"]).toBe(0.9);
    expect(patch["deEsser.enabled"]).toBe(true);
    expect(patch["deEsser.rangeDb"] as number).toBeLessThan(-3.5);
  });

  it("降噪目标：启用降噪并提高最大衰减", () => {
    const patch = proposeIterationPatch(evaluation("noise", [delta("snrDb", 20, false, 30)]), createDefaultState());
    expect(patch["denoise.enabled"]).toBe(true);
    expect(patch["denoise.maxReductionDb"] as number).toBeGreaterThan(0);
  });

  it("去齿音目标：启用去齿音并加大衰减", () => {
    const patch = proposeIterationPatch(
      evaluation("deess", [delta("sibilanceRatio", 0.4, false, 0.2)]),
      createDefaultState(),
    );
    expect(patch["deEsser.enabled"]).toBe(true);
    expect(patch["deEsser.rangeDb"] as number).toBeLessThan(-3.5);
  });

  it("温暖目标：提高动态提升并抬高低频目标曲线", () => {
    const base = createDefaultState();
    const patch = proposeIterationPatch(evaluation("warmth", []), base);
    expect(patch["dynamics.maxBoostDb"] as number).toBeGreaterThan(4);
    const target = patch["eq.target"] as number[];
    const previous = base["eq.target"]?.value as number[];
    expect(target[0]).toBeCloseTo((previous[0] ?? 0) + 1, 5);
    expect(target[1]).toBeCloseTo((previous[1] ?? 0) + 0.5, 5);
  });

  it("自定义目标不生成补丁", () => {
    const patch = proposeIterationPatch(evaluation("custom", [delta("lufs", -20, false, -14)]), createDefaultState());
    expect(patch).toEqual({});
  });
});
