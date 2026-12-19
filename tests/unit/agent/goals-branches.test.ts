/**
 * Agent 目标评估分支：去齿音、温暖、广播、自定义与安全约束失败。
 */
import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import { evaluationScore, evaluateGoal, metricSnapshot, resolveGoal } from "../../../src/core/agent/goals";
import type { AgentEvaluation, AgentGoalSpec, AgentIntent } from "../../../src/core/agent/types";
import type { MeasurementResult } from "../../../src/core/measure/types";
import { measurementFixture } from "./measurement-fixture";

/**
 * 构造意图。
 *
 * @param text 用户原文
 * @param target 音色
 * @returns 意图
 */
function intent(text: string, target: AgentIntent["target"] = "naturalness"): AgentIntent {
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

/**
 * 构造目标。
 *
 * @param type 类型
 * @param target 目标值
 * @param tolerance 容差
 * @returns 目标
 */
function goal(
  type: AgentGoalSpec["type"],
  target: Record<string, number>,
  tolerance: Record<string, number>,
): AgentGoalSpec {
  return {
    type,
    target,
    tolerance,
    constraints: ["no_clipping", "no_nan", "no_output_over_1", "param_range"],
    priority: "primary",
    userText: "测试",
    measurable: true,
  };
}

/**
 * 构造低频能量与 Mud 可控的测量。
 *
 * @param energyDb 低频能量
 * @param mudDb 低中频淤积
 * @returns 测量
 */
function withLowEnergy(energyDb: number, mudDb = 8): MeasurementResult {
  const base = measurementFixture();
  return measurementFixture({
    mudDb,
    bands: base.bands.map((band, index) => ({ ...band, energyDb: index < 4 ? energyDb : band.energyDb })),
  });
}

describe("resolveGoal 分支", () => {
  it("齿音、温暖、广播与显式响度", () => {
    const params = createDefaultState();
    expect(resolveGoal(intent("齿音有点重"), params).type).toBe("deess");
    expect(resolveGoal(intent("声音暖一点"), params).type).toBe("warmth");
    expect(resolveGoal(intent("随便调一下", "warmth"), params).type).toBe("warmth");
    expect(resolveGoal(intent("广播播出"), params).type).toBe("broadcast");
    const explicit = resolveGoal(intent("响度到 -14 LUFS"), params);
    expect(explicit.type).toBe("loudness");
    expect(explicit.target["lufs"]).toBe(-14);
    expect(resolveGoal(intent("随便调一下"), params).measurable).toBe(false);
  });

  it("广播关键词优先于清晰关键词", () => {
    expect(resolveGoal(intent("广播里要清晰"), createDefaultState()).type).toBe("broadcast");
  });
});

describe("evaluateGoal 分支", () => {
  it("去齿音：齿音比例下降即达标", () => {
    const evaluation = evaluateGoal(
      goal("deess", { sibilanceRatio: 0.9, harshDb: 0 }, { sibilanceRatio: 0.05, harshDb: 0.5 }),
      measurementFixture({ repair: { ...measurementFixture().repair, sibilanceRatio: 0.4 } }),
      measurementFixture({ repair: { ...measurementFixture().repair, sibilanceRatio: 0.2 } }),
      "txn-deess",
      0,
    );
    expect(evaluation.success).toBe("met");
    expect(evaluation.metrics.find((metric) => metric.metric === "sibilanceRatio")?.passed).toBe(true);
  });

  it("温暖：低频抬升达标，未抬升为部分达标", () => {
    const spec = goal("warmth", { lowBandEnergyDelta: 1, mudDbMax: 3 }, { lowBandEnergyDelta: 0.5, mudDbMax: 0 });
    const met = evaluateGoal(spec, withLowEnergy(0), withLowEnergy(2, 2), "txn-warm-1", 0);
    expect(met.success).toBe("met");
    const partial = evaluateGoal(spec, withLowEnergy(0, 2), withLowEnergy(0, 2), "txn-warm-2", 0);
    expect(partial.success).toBe("partial");
    expect(partial.metrics.find((metric) => metric.metric === "lowBandEnergyDb")?.passed).toBe(false);
  });

  it("广播：LRA 保持时达标，动态被压扁触发安全约束", () => {
    const spec = goal("broadcast", { lufs: -23, truePeakDbtp: -1, lra: 3 }, { lufs: 1, truePeakDbtp: 0.1, lra: 1 });
    const met = evaluateGoal(
      spec,
      measurementFixture({ lufs: -20, lra: 8 }),
      measurementFixture({ lufs: -23, lra: 8, truePeakDbtp: -1.2 }),
      "txn-bc-1",
      0,
    );
    expect(met.success).toBe("met");
    const crushed = evaluateGoal(
      spec,
      measurementFixture({ lufs: -20, lra: 8 }),
      measurementFixture({ lufs: -23, lra: 6, truePeakDbtp: -1.2 }),
      "txn-bc-2",
      0,
    );
    expect(crushed.success).toBe("not_met");
    expect(crushed.guardrails.find((entry) => entry.name === "lra_not_crushed")?.passed).toBe(false);
  });

  it("自定义目标：相对改善达标，无改善不达标", () => {
    const spec = goal("custom", { scoreDelta: 0.25 }, { scoreDelta: 0 });
    const improved = evaluateGoal(
      spec,
      measurementFixture({ clipping: { count: 5, longestRun: 2, ratio: 0.01 } }),
      measurementFixture({ clipping: { count: 0, longestRun: 0, ratio: 0 } }),
      "txn-custom-1",
      0,
    );
    expect(improved.success).toBe("met");
    const unchanged = evaluateGoal(spec, measurementFixture(), measurementFixture(), "txn-custom-2", 0);
    expect(unchanged.success).toBe("not_met");
  });

  it("广播：处理后静音触发 no_regression，处理前静音不误报", () => {
    const spec = goal("broadcast", { lufs: -23, truePeakDbtp: -1, lra: 3 }, { lufs: 1, truePeakDbtp: 0.1, lra: 1 });
    const silentAfter = evaluateGoal(
      spec,
      measurementFixture({ lufs: -20, lra: 8 }),
      measurementFixture({ lufs: -120, lra: 8, truePeakDbtp: -1.2 }),
      "txn-bc-silent",
      0,
    );
    expect(silentAfter.success).toBe("not_met");
    expect(silentAfter.guardrails.find((entry) => entry.name === "no_regression")?.passed).toBe(false);
    const silentBefore = evaluateGoal(
      spec,
      measurementFixture({ lufs: -130, lra: 8 }),
      measurementFixture({ lufs: -120, lra: 8, truePeakDbtp: -1.2 }),
      "txn-bc-silent-before",
      0,
    );
    expect(silentBefore.guardrails.find((entry) => entry.name === "no_regression")?.passed).toBe(true);
  });

  it("清晰度：新增 DC 触发 no_new_artifacts，边界 0.001 不误报", () => {
    const spec = goal("clarity", { mudDbDelta: -1, harshDbDelta: -1, hfCutoffHzDelta: 0 }, {});
    const added = evaluateGoal(
      spec,
      measurementFixture({ dcOffset: { left: 0, right: 0, maxAbs: 0 } }),
      measurementFixture({ dcOffset: { left: 0.05, right: 0.05, maxAbs: 0.05 } }),
      "txn-clarity-dc",
      0,
    );
    expect(added.success).toBe("not_met");
    expect(added.guardrails.find((entry) => entry.name === "no_new_artifacts")?.passed).toBe(false);
    const boundary = evaluateGoal(
      spec,
      measurementFixture({ dcOffset: { left: 0, right: 0, maxAbs: 0 } }),
      measurementFixture({ dcOffset: { left: 0.001, right: 0.001, maxAbs: 0.001 } }),
      "txn-clarity-dc-edge",
      0,
    );
    expect(boundary.guardrails.find((entry) => entry.name === "no_new_artifacts")?.passed).toBe(true);
  });

  it("降噪：SNR 恰好 +3 dB 判为达标，噪声底上升与 SNR 差一点判为部分/未达标", () => {
    const spec = goal("noise", { snrDbDelta: 3, noiseFloorDbDelta: -1 }, { snrDbDelta: 0.5, noiseFloorDbDelta: 0.5 });
    const before = measurementFixture({
      repair: { ...measurementFixture().repair, snrDb: 30, noiseFloorDb: -60 },
    });
    const met = evaluateGoal(
      spec,
      before,
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 33, noiseFloorDb: -60.5 } }),
      "txn-noise-edge",
      0,
    );
    expect(met.success).toBe("met");
    expect(met.metrics.every((metric) => metric.passed)).toBe(true);
    const partial = evaluateGoal(
      spec,
      before,
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 33, noiseFloorDb: -59 } }),
      "txn-noise-floor",
      0,
    );
    expect(partial.success).toBe("partial");
    expect(partial.metrics.find((metric) => metric.metric === "noiseFloorDb")?.passed).toBe(false);
    const notMet = evaluateGoal(
      spec,
      before,
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 32.9, noiseFloorDb: -59 } }),
      "txn-noise-near",
      0,
    );
    expect(notMet.success).toBe("not_met");
    expect(notMet.metrics.find((metric) => metric.metric === "snrDb")?.passed).toBe(false);
  });

  it("响度：真峰值超限时只判部分达标", () => {
    const spec = goal("loudness", { lufs: -16, truePeakDbtp: -1 }, { lufs: 0.3, truePeakDbtp: 0.1 });
    const evaluation = evaluateGoal(
      spec,
      measurementFixture({ lufs: -24, truePeakDbtp: -2 }),
      measurementFixture({ lufs: -16, truePeakDbtp: -0.5 }),
      "txn-loudness-tp",
      0,
    );
    expect(evaluation.success).toBe("partial");
    expect(evaluation.metrics.find((metric) => metric.metric === "lufs")?.passed).toBe(true);
    expect(evaluation.metrics.find((metric) => metric.metric === "truePeakDbtp")?.passed).toBe(false);
  });

  it("非有限指标触发 no_nan 约束", () => {
    const evaluation = evaluateGoal(
      goal("loudness", { lufs: -16, truePeakDbtp: -1 }, { lufs: 0.3, truePeakDbtp: 0.1 }),
      measurementFixture(),
      measurementFixture({ lufs: Number.NaN }),
      "txn-nan",
      0,
    );
    expect(evaluation.success).toBe("not_met");
    expect(evaluation.guardrails.find((entry) => entry.name === "no_nan")?.passed).toBe(false);
  });

  it("输出峰值超过 0 dBFS 触发 no_output_over_1", () => {
    const evaluation = evaluateGoal(
      goal("loudness", { lufs: -16, truePeakDbtp: -1 }, { lufs: 0.3, truePeakDbtp: 0.1 }),
      measurementFixture({ lufs: -24 }),
      measurementFixture({ lufs: -16, peakDb: 0.5, truePeakDbtp: -1 }),
      "txn-peak",
      0,
    );
    expect(evaluation.success).toBe("not_met");
    expect(evaluation.guardrails.find((entry) => entry.name === "no_output_over_1")?.passed).toBe(false);
  });

  it("降噪过度压制响度时触发 no_over_suppression", () => {
    const evaluation = evaluateGoal(
      goal("noise", { snrDbDelta: 3, noiseFloorDbDelta: -1 }, { snrDbDelta: 0.5, noiseFloorDbDelta: 0.5 }),
      measurementFixture({ lufs: -16, repair: { ...measurementFixture().repair, snrDb: 30, noiseFloorDb: -60 } }),
      measurementFixture({ lufs: -30, repair: { ...measurementFixture().repair, snrDb: 35, noiseFloorDb: -66 } }),
      "txn-noise",
      0,
    );
    expect(evaluation.success).toBe("not_met");
    expect(evaluation.guardrails.find((entry) => entry.name === "no_over_suppression")?.passed).toBe(false);
  });
});

describe("目标缺省值与空测量回退", () => {
  it("metricSnapshot 在无频段时返回 -120 低频能量", () => {
    const snapshot = metricSnapshot(measurementFixture({ bands: [] }));
    expect(snapshot["lowBandEnergyDb"]).toBe(-120);
  });

  it("目标缺省 target/tolerance 时使用安全默认值", () => {
    const before = measurementFixture({ lufs: -20, truePeakDbtp: -2, lra: 8 });
    const after = measurementFixture({ lufs: -16, truePeakDbtp: -1.2, lra: 8 });
    const loudness = evaluateGoal(goal("loudness", {}, {}), before, after, "txn-default-loudness", 0);
    expect(loudness.metrics.find((metric) => metric.metric === "lufs")?.target).toBe(-16);
    expect(loudness.metrics.find((metric) => metric.metric === "truePeakDbtp")?.target).toBe(-1);
    const broadcast = evaluateGoal(goal("broadcast", {}, {}), before, after, "txn-default-broadcast", 0);
    expect(broadcast.metrics.find((metric) => metric.metric === "lra")?.target).toBe(3);
    const clarity = evaluateGoal(
      goal("clarity", {}, {}),
      measurementFixture({ mudDb: 8, harshDb: 6 }),
      measurementFixture({ mudDb: 6, harshDb: 4 }),
      "txn-default-clarity",
      0,
    );
    expect(clarity.metrics.find((metric) => metric.metric === "mudDb")?.tolerance).toBe(0.5);
    const noise = evaluateGoal(
      goal("noise", {}, {}),
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 30, noiseFloorDb: -60 } }),
      measurementFixture({ repair: { ...measurementFixture().repair, snrDb: 35, noiseFloorDb: -62 } }),
      "txn-default-noise",
      0,
    );
    expect(noise.metrics.find((metric) => metric.metric === "snrDb")?.target).toBe(3);
    expect(noise.metrics.find((metric) => metric.metric === "snrDb")?.tolerance).toBe(0.5);
    const deess = evaluateGoal(
      goal("deess", {}, {}),
      measurementFixture({ repair: { ...measurementFixture().repair, sibilanceRatio: 0.4 } }),
      measurementFixture({ repair: { ...measurementFixture().repair, sibilanceRatio: 0.2 } }),
      "txn-default-deess",
      0,
    );
    expect(deess.metrics.find((metric) => metric.metric === "sibilanceRatio")?.tolerance).toBe(0.05);
    const warmth = evaluateGoal(
      goal("warmth", {}, {}),
      withLowEnergy(0, 2),
      withLowEnergy(2, 2),
      "txn-default-warmth",
      0,
    );
    expect(warmth.metrics.find((metric) => metric.metric === "mudDb")?.target).toBe(3);
  });

  it("resolveGoal 在参数缺失时回退 -16 LUFS", () => {
    const params = createDefaultState();
    delete params["loudness.targetLufs"];
    const resolved = resolveGoal(intent("响度"), params);
    expect(resolved.type).toBe("loudness");
    expect(resolved.target["lufs"]).toBe(-16);
  });

  it("evaluationScore 无安全约束时只按指标比例计分", () => {
    const evaluation: AgentEvaluation = {
      transactionId: "txn-score",
      goal: goal("custom", {}, {}),
      before: {},
      after: {},
      delta: {},
      success: "partial",
      confidence: 0.5,
      reasons: [],
      metrics: [
        {
          metric: "relativeImprovement",
          before: 0,
          after: 1,
          delta: 1,
          target: 1,
          tolerance: 0,
          passed: true,
        },
      ],
      guardrails: [],
      iteration: 0,
      evaluatedAt: "2026-12-11T00:00:00.000Z",
    };
    expect(evaluationScore(evaluation)).toBeCloseTo(1, 6);
  });
});

describe("evaluationScore", () => {
  it("无指标时为 0", () => {
    const evaluation: AgentEvaluation = {
      transactionId: "txn-empty",
      goal: goal("custom", {}, {}),
      before: {},
      after: {},
      delta: {},
      success: "not_met",
      confidence: 0,
      reasons: [],
      metrics: [],
      guardrails: [],
      iteration: 0,
      evaluatedAt: "2026-12-11T00:00:00.000Z",
    };
    expect(evaluationScore(evaluation)).toBe(0);
  });
});
