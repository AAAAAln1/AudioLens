/**
 * Agent 迭代参数建议：由评估结果生成下一次可执行参数补丁。
 *
 * 与目标评估解耦，便于单独测试与复用；所有数值都限制在 schema 范围内。
 */
import { PARAM_SCHEMA_MAP } from "../params/schema/index";
import type { ParamState } from "../params/types";
import { validateValue } from "../params/validate";
import type { AgentEvaluation } from "./types";

/**
 * 构造有界数字调整。
 *
 * @param params 参数
 * @param key 键
 * @param delta 期望增量
 * @returns 数值或 null
 */
function boundedNumber(params: ParamState, key: string, delta: number): number | null {
  const definition = PARAM_SCHEMA_MAP[key];
  const current = params[key]?.value;
  if (!definition || definition.min === undefined || definition.max === undefined || typeof current !== "number") {
    return null;
  }
  const span = definition.max - definition.min;
  const limit = span * 0.2;
  const next = Math.max(definition.min, Math.min(definition.max, current + Math.max(-limit, Math.min(limit, delta))));
  if (Math.abs(next - current) < 1e-9) {
    return null;
  }
  return validateValue(definition, next).ok ? next : null;
}

/**
 * 按评估结果生成下一次迭代参数。
 *
 * @param evaluation 评估
 * @param params 当前参数
 * @returns 参数补丁
 */
export function proposeIterationPatch(evaluation: AgentEvaluation, params: ParamState): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const failed = evaluation.metrics.filter((metric) => !metric.passed).map((metric) => metric.metric);
  const goalMechanism = evaluation.goal.type;
  if (goalMechanism === "loudness" || goalMechanism === "broadcast") {
    const lufsMetric = evaluation.metrics.find((metric) => metric.metric === "lufs");
    if (lufsMetric && !lufsMetric.passed && lufsMetric.target !== null) {
      const delta = lufsMetric.target - lufsMetric.after;
      const next = boundedNumber(params, "loudness.targetLufs", delta);
      if (next !== null) {
        patch["loudness.targetLufs"] = next;
      }
    }
    const tpMetric = evaluation.metrics.find((metric) => metric.metric === "truePeakDbtp");
    if (tpMetric && !tpMetric.passed) {
      const next = boundedNumber(params, "loudness.targetTruePeakDbtp", -0.3);
      if (next !== null) {
        patch["loudness.targetTruePeakDbtp"] = next;
      }
    }
    if (failed.includes("lra")) {
      const next = boundedNumber(params, "dynamics.maxBoostDb", -0.5);
      if (next !== null) {
        patch["dynamics.maxBoostDb"] = next;
      }
    }
  } else if (goalMechanism === "clarity") {
    if (failed.includes("mudDb")) {
      const next = boundedNumber(params, "eq.step", 0.05);
      if (next !== null) {
        patch["eq.step"] = next;
      }
    }
    if (failed.includes("harshDb")) {
      patch["deEsser.enabled"] = true;
      const next = boundedNumber(params, "deEsser.rangeDb", -1);
      if (next !== null) {
        patch["deEsser.rangeDb"] = next;
      }
    }
  } else if (goalMechanism === "noise") {
    patch["denoise.enabled"] = true;
    const next = boundedNumber(params, "denoise.maxReductionDb", 2);
    if (next !== null) {
      patch["denoise.maxReductionDb"] = next;
    }
  } else if (goalMechanism === "deess") {
    patch["deEsser.enabled"] = true;
    const next = boundedNumber(params, "deEsser.rangeDb", -1);
    if (next !== null) {
      patch["deEsser.rangeDb"] = next;
    }
  } else if (goalMechanism === "warmth") {
    const next = boundedNumber(params, "dynamics.maxBoostDb", 0.5);
    if (next !== null) {
      patch["dynamics.maxBoostDb"] = next;
    }
    const lowEq = params["eq.target"]?.value;
    if (Array.isArray(lowEq)) {
      const target = lowEq.map((value) => (typeof value === "number" ? value : 0));
      target[0] = (target[0] ?? 0) + 1;
      target[1] = (target[1] ?? 0) + 0.5;
      patch["eq.target"] = target;
    }
  }
  return patch;
}
