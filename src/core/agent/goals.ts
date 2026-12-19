/**
 * Agent 可度量目标：意图到目标、目标评估、迭代参数建议。
 *
 * 只依据 MeasurementResult 判断，不调用 LLM，不伪造达标。
 */
import type { MeasurementResult } from "../measure/types";
import type { ParamState } from "../params/types";
import type { AgentEvaluation, AgentGoalSpec, AgentGuardrail, AgentIntent, AgentMetricDelta } from "./types";
import { evaluateSkill } from "./skills/evaluate";
import { loudnessMetric, loudnessRequest } from "./loudness";

/**
 * 读取数字参数。
 *
 * @param params 参数
 * @param key 键
 * @param fallback 回退
 * @returns 数字
 */
function numberParam(params: ParamState, key: string, fallback: number): number {
  const value = params[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 低频段平均能量。
 *
 * @param measurement 测量
 * @param count 段数
 * @returns dB
 */
function lowBandEnergy(measurement: MeasurementResult, count = 4): number {
  const bands = measurement.bands.slice(0, Math.max(1, count));
  if (bands.length === 0) {
    return -120;
  }
  return bands.reduce((sum, band) => sum + band.energyDb, 0) / bands.length;
}

/**
 * 提取评估用指标快照。
 *
 * @param measurement 测量
 * @returns 指标
 */
export function metricSnapshot(measurement: MeasurementResult): Record<string, number> {
  return {
    lufs: measurement.lufs,
    lra: measurement.lra,
    truePeakDbtp: measurement.truePeakDbtp,
    mudDb: measurement.mudDb,
    harshDb: measurement.harshDb,
    hfCutoffHz: measurement.hfCutoffHz,
    sibilanceRatio: measurement.repair.sibilanceRatio,
    snrDb: measurement.repair.snrDb,
    noiseFloorDb: measurement.repair.noiseFloorDb,
    clippingCount: measurement.clipping.count,
    dcOffset: measurement.dcOffset.maxAbs,
    correlation: measurement.correlation,
    crestDb: measurement.crestDb,
    lowBandEnergyDb: lowBandEnergy(measurement),
  };
}

/**
 * 由意图推导可度量目标。
 *
 * @param intent 意图
 * @param params 当前参数
 * @returns 目标
 */
export function resolveGoal(intent: AgentIntent, params: ParamState): AgentGoalSpec {
  const text = intent.userText;
  const base = {
    userText: text,
    priority: "primary" as const,
    constraints: ["no_clipping", "no_nan", "no_output_over_1", "param_range"] as const,
  };
  const request = loudnessRequest(text);
  if (/广播|播出|电台/.test(text)) {
    return {
      ...base,
      type: "broadcast",
      target: { lufs: request.lufs ?? -23, truePeakDbtp: -1, lra: 3 },
      tolerance: { lufs: 1, truePeakDbtp: 0.1, lra: 1 },
      measurable: true,
    };
  }
  if (request.lufs !== undefined) {
    return {
      ...base,
      type: "loudness",
      target: { lufs: request.lufs, truePeakDbtp: -1 },
      tolerance: { lufs: 0.3, truePeakDbtp: 0.1 },
      measurable: true,
    };
  }
  if (/齿音|咝|sibil/i.test(text)) {
    return {
      ...base,
      type: "deess",
      target: { sibilanceRatio: 0.9, harshDb: 0 },
      tolerance: { sibilanceRatio: 0.05, harshDb: 0.5 },
      measurable: true,
    };
  }
  if (/降噪|噪声|底噪|嘶声|电流/.test(text)) {
    return {
      ...base,
      type: "noise",
      target: { snrDbDelta: 3, noiseFloorDbDelta: -1 },
      tolerance: { snrDbDelta: 0.5, noiseFloorDbDelta: 0.5 },
      measurable: true,
    };
  }
  if (/暖|厚|低频/.test(text) || intent.target === "warmth") {
    return {
      ...base,
      type: "warmth",
      target: { lowBandEnergyDelta: 1, mudDbMax: 3 },
      tolerance: { lowBandEnergyDelta: 0.5, mudDbMax: 0 },
      measurable: true,
    };
  }
  if (/清晰|清楚|闷|透|刺/.test(text) || intent.target === "clarity") {
    return {
      ...base,
      type: "clarity",
      target: { mudDbDelta: -1, harshDbDelta: -1, hfCutoffHzDelta: 0 },
      tolerance: { mudDbDelta: 0.5, harshDbDelta: 0.5, hfCutoffHzDelta: 0 },
      measurable: true,
    };
  }
  if (/响|音量|LUFS/i.test(text) || intent.target === "loudness" || intent.goal === "master") {
    const lufs = numberParam(params, "loudness.targetLufs", -16);
    return {
      ...base,
      type: "loudness",
      target: { lufs, truePeakDbtp: -1 },
      tolerance: { lufs: 0.3, truePeakDbtp: 0.1 },
      measurable: true,
    };
  }
  return {
    ...base,
    type: "custom",
    target: { scoreDelta: 0.25 },
    tolerance: { scoreDelta: 0 },
    measurable: false,
  };
}

/**
 * 构造指标对比。
 *
 * @param metric 指标
 * @param before 处理前
 * @param after 处理后
 * @param target 目标
 * @param tolerance 容差
 * @param passed 是否通过
 * @returns 对比
 */
function metricDelta(
  metric: string,
  before: number,
  after: number,
  target: number | null,
  tolerance: number | null,
  passed: boolean,
): AgentMetricDelta {
  return { metric, before, after, delta: after - before, target, tolerance, passed };
}

/**
 * 构造约束检查。
 *
 * @param name 名称
 * @param passed 是否通过
 * @param detail 说明
 * @returns 约束
 */
function guardrail(name: string, passed: boolean, detail: string): AgentGuardrail {
  return { name, passed, detail };
}

/**
 * 评估目标是否达成。
 *
 * @param goal 目标
 * @param before 处理前测量
 * @param after 处理后测量
 * @param transactionId 事务 ID
 * @param iteration 迭代轮次
 * @param evaluatedAt 评估时间
 * @returns 评估
 */
export function evaluateGoal(
  goal: AgentGoalSpec,
  before: MeasurementResult,
  after: MeasurementResult,
  transactionId: string,
  iteration: number,
  evaluatedAt = new Date().toISOString(),
): AgentEvaluation {
  const b = metricSnapshot(before);
  const a = metricSnapshot(after);
  const metrics: AgentMetricDelta[] = [];
  const guardrails: AgentGuardrail[] = [];
  const reasons: string[] = [];
  const hasNaN = [a.lufs, a.truePeakDbtp, a.mudDb, a.harshDb].some((value) => !Number.isFinite(value));
  guardrails.push(guardrail("no_nan", !hasNaN, hasNaN ? "处理后指标包含非有限值" : "指标均为有限值"));
  guardrails.push(
    guardrail(
      "no_clipping",
      after.clipping.count === 0,
      after.clipping.count > 0 ? `处理后仍存在 ${after.clipping.count} 个削波采样` : "处理后无削波",
    ),
  );
  guardrails.push(
    guardrail(
      "no_output_over_1",
      after.peakDb <= 0,
      after.peakDb > 0 ? `峰值 ${after.peakDb.toFixed(2)} dBFS 超过 0 dBFS` : "输出峰值未超过 0 dBFS",
    ),
  );

  if (goal.skillId) {
    metrics.push(...evaluateSkill(goal, before, after));
    guardrails.push(
      guardrail(
        "no_regression",
        after.lufs > -120 && metrics.every((m) => Number.isFinite(m.after)),
        "输出需非静音且技能指标有限",
      ),
    );
    reasons.push("仅评估实测指标，音色与空间感需等响试听确认");
  } else if (goal.type === "loudness" || goal.type === "broadcast") {
    const targetTp = goal.target["truePeakDbtp"] ?? -1;
    const tolTp = goal.tolerance["truePeakDbtp"] ?? 0.1;
    metrics.push(
      metricDelta(
        "truePeakDbtp",
        b["truePeakDbtp"] ?? 0,
        a["truePeakDbtp"] ?? 0,
        targetTp,
        tolTp,
        (a["truePeakDbtp"] ?? 0) <= targetTp + tolTp,
      ),
    );
    if (goal.type === "broadcast") {
      const targetLra = goal.target["lra"] ?? 3;
      metrics.push(metricDelta("lra", b["lra"] ?? 0, a["lra"] ?? 0, targetLra, 1, (a["lra"] ?? 0) >= targetLra - 0.5));
      guardrails.push(
        guardrail(
          "lra_not_crushed",
          (a["lra"] ?? 0) >= (b["lra"] ?? 0) - 1,
          (a["lra"] ?? 0) < (b["lra"] ?? 0) - 1 ? "动态范围下降超过 1 LU" : "动态范围未明显下降",
        ),
      );
    }
    guardrails.push(
      guardrail(
        "no_regression",
        (a["lufs"] ?? 0) > -120 || (b["lufs"] ?? 0) <= -120,
        (a["lufs"] ?? 0) <= -120 ? "处理后为静音" : "响度有效",
      ),
    );
  } else if (goal.type === "clarity") {
    const mudPassed = (b["mudDb"] ?? 0) - (a["mudDb"] ?? 0) >= 1 || (a["mudDb"] ?? 0) <= 1;
    metrics.push(
      metricDelta("mudDb", b["mudDb"] ?? 0, a["mudDb"] ?? 0, -1, goal.tolerance["mudDbDelta"] ?? 0.5, mudPassed),
    );
    const harshPassed = (b["harshDb"] ?? 0) - (a["harshDb"] ?? 0) >= 1 || (a["harshDb"] ?? 0) <= 1;
    metrics.push(
      metricDelta(
        "harshDb",
        b["harshDb"] ?? 0,
        a["harshDb"] ?? 0,
        -1,
        goal.tolerance["harshDbDelta"] ?? 0.5,
        harshPassed,
      ),
    );
    metrics.push(
      metricDelta(
        "hfCutoffHz",
        b["hfCutoffHz"] ?? 0,
        a["hfCutoffHz"] ?? 0,
        b["hfCutoffHz"] ?? 0,
        0,
        (a["hfCutoffHz"] ?? 0) >= (b["hfCutoffHz"] ?? 0) - 1,
      ),
    );
    guardrails.push(
      guardrail(
        "no_regression",
        (a["mudDb"] ?? 0) <= (b["mudDb"] ?? 0) + 0.5 && (a["harshDb"] ?? 0) <= (b["harshDb"] ?? 0) + 0.5,
        "低中频或高频刺耳未明显变差",
      ),
    );
    guardrails.push(
      guardrail("no_new_artifacts", after.dcOffset.maxAbs <= Math.max(before.dcOffset.maxAbs, 0.001), "未新增 DC"),
    );
  } else if (goal.type === "noise") {
    const snrDelta = (a["snrDb"] ?? 0) - (b["snrDb"] ?? 0);
    metrics.push(
      metricDelta("snrDb", b["snrDb"] ?? 0, a["snrDb"] ?? 0, 3, goal.tolerance["snrDbDelta"] ?? 0.5, snrDelta >= 3),
    );
    metrics.push(
      metricDelta(
        "noiseFloorDb",
        b["noiseFloorDb"] ?? 0,
        a["noiseFloorDb"] ?? 0,
        (b["noiseFloorDb"] ?? 0) - 1,
        0,
        (a["noiseFloorDb"] ?? 0) <= (b["noiseFloorDb"] ?? 0) + 0.5,
      ),
    );
    guardrails.push(
      guardrail(
        "no_over_suppression",
        (a["lufs"] ?? 0) >= (b["lufs"] ?? -120) - 6 && (a["crestDb"] ?? 0) >= (b["crestDb"] ?? 0) - 3,
        "响度与瞬态未被过度压制",
      ),
    );
  } else if (goal.type === "deess") {
    const ratioBefore = Math.max(1e-9, b["sibilanceRatio"] ?? 0);
    const ratioAfter = a["sibilanceRatio"] ?? 0;
    metrics.push(
      metricDelta(
        "sibilanceRatio",
        b["sibilanceRatio"] ?? 0,
        ratioAfter,
        ratioBefore * 0.9,
        goal.tolerance["sibilanceRatio"] ?? 0.05,
        ratioAfter <= ratioBefore * 0.95,
      ),
    );
    metrics.push(
      metricDelta(
        "harshDb",
        b["harshDb"] ?? 0,
        a["harshDb"] ?? 0,
        b["harshDb"] ?? 0,
        0.5,
        (a["harshDb"] ?? 0) <= (b["harshDb"] ?? 0) + 0.5,
      ),
    );
  } else if (goal.type === "warmth") {
    const lowDelta = (a["lowBandEnergyDb"] ?? -120) - (b["lowBandEnergyDb"] ?? -120);
    metrics.push(
      metricDelta(
        "lowBandEnergyDb",
        b["lowBandEnergyDb"] ?? -120,
        a["lowBandEnergyDb"] ?? -120,
        1,
        goal.tolerance["lowBandEnergyDelta"] ?? 0.5,
        lowDelta >= 1,
      ),
    );
    metrics.push(
      metricDelta(
        "mudDb",
        b["mudDb"] ?? 0,
        a["mudDb"] ?? 0,
        goal.target["mudDbMax"] ?? 3,
        0,
        (a["mudDb"] ?? 0) <= (goal.target["mudDbMax"] ?? 3),
      ),
    );
  } else {
    const improvement =
      Number.isFinite(a["lufs"]) &&
      Number.isFinite(b["lufs"]) &&
      (after.clipping.count < before.clipping.count ||
        (a["harshDb"] ?? 99) < (b["harshDb"] ?? 99) ||
        (a["mudDb"] ?? 99) < (b["mudDb"] ?? 99));
    metrics.push(metricDelta("relativeImprovement", 0, improvement ? 1 : 0, 1, 0, improvement));
    reasons.push("该目标无法完全客观度量，使用相对改善与安全约束评估");
  }

  if (!goal.skillId) {
    const loudness = loudnessMetric(goal, before.lufs, after.lufs);
    if (loudness) metrics.unshift(loudness);
  }
  // 分支内还会追加安全约束（如广播 LRA、降噪过度压制），必须在全部约束收集后判定。
  const passAllGuardrails = guardrails.every((entry) => entry.passed);
  const primaryPassed = metrics.filter((metric) => metric.passed).length;
  const allPrimary = metrics.length > 0 && primaryPassed === metrics.length;
  const anyImprovement = metrics.some((metric) =>
    metric.metric === "hfCutoffHz" ? metric.after >= metric.before : metric.delta < 0 || metric.after < metric.before,
  );
  const success: AgentEvaluation["success"] =
    allPrimary && passAllGuardrails
      ? "met"
      : passAllGuardrails && (primaryPassed > 0 || (!goal.skillId && anyImprovement))
        ? "partial"
        : "not_met";
  for (const metric of metrics) {
    reasons.push(
      `${metric.metric}：${metric.before.toFixed(2)} → ${metric.after.toFixed(2)}（目标 ${metric.target === null ? "—" : metric.target.toFixed(2)}，容差 ${metric.tolerance === null ? "—" : metric.tolerance.toFixed(2)}，${metric.passed ? "通过" : "未通过"}）`,
    );
  }
  for (const entry of guardrails) {
    if (!entry.passed) {
      reasons.push(`安全约束 ${entry.name} 未通过：${entry.detail}`);
    }
  }
  const ratio = metrics.length > 0 ? primaryPassed / metrics.length : 0;
  const guardrailRatio =
    guardrails.length > 0 ? guardrails.filter((entry) => entry.passed).length / guardrails.length : 1;
  const confidence = Math.max(0, Math.min(1, 0.35 + 0.4 * ratio + 0.25 * guardrailRatio));
  return {
    transactionId,
    goal,
    before: b,
    after: a,
    delta: Object.fromEntries(Object.keys(a).map((key) => [key, (a[key] ?? 0) - (b[key] ?? 0)])),
    success,
    confidence,
    reasons,
    metrics,
    guardrails,
    iteration,
    evaluatedAt,
  };
}

/**
 * 评估分数（通过项比例，用于判断是否有改善）。
 *
 * @param evaluation 评估
 * @returns 0–1
 */
export function evaluationScore(evaluation: AgentEvaluation): number {
  if (evaluation.metrics.length === 0) {
    return 0;
  }
  const metricRatio = evaluation.metrics.filter((metric) => metric.passed).length / evaluation.metrics.length;
  const guardrailRatio =
    evaluation.guardrails.length > 0
      ? evaluation.guardrails.filter((entry) => entry.passed).length / evaluation.guardrails.length
      : 1;
  return metricRatio * 0.8 + guardrailRatio * 0.2;
}

export { proposeIterationPatch } from "./goals-iteration";
