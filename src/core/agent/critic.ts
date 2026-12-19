/**
 * 自评与调整（Phase 14）：按失败码生成有界参数调整，最多 4 轮。
 */
import { PARAM_SCHEMA_MAP } from "../params/schema/index";
import type { ParamState, ParamValue } from "../params/types";
import { validateValue } from "../params/validate";
import type { EvaluationReport, ParamAdjustment } from "./types";

/**
 * 读取数字参数。
 *
 * @param params 参数
 * @param key 键
 * @returns 数字或 null
 */
function numberValue(params: ParamState, key: string): number | null {
  const value = (params as ParamState)[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 构造数字调整（单次不超过范围的 20%）。
 *
 * @param params 参数
 * @param key 参数键
 * @param desiredDelta 期望增量
 * @param reason 理由
 * @returns 调整或 null
 */
function numericAdjustment(
  params: ParamState,
  key: string,
  desiredDelta: number,
  reason: string,
): ParamAdjustment | null {
  const definition = PARAM_SCHEMA_MAP[key];
  const current = numberValue(params, key);
  if (!definition || current === null || definition.min === undefined || definition.max === undefined) {
    return null;
  }
  const span = definition.max - definition.min;
  const limit = span * 0.2;
  const delta = Math.max(-limit, Math.min(limit, desiredDelta));
  const next = Math.max(definition.min, Math.min(definition.max, current + delta));
  if (Math.abs(next - current) < 1e-9) {
    return null;
  }
  const adjustment: ParamAdjustment = { paramKey: key, from: current, to: next, reason };
  const validation = validateValue(definition, next);
  return validation.ok ? adjustment : null;
}

/**
 * 构造布尔调整。
 *
 * @param params 参数
 * @param key 参数键
 * @param next 目标值
 * @param reason 理由
 * @returns 调整或 null
 */
function booleanAdjustment(params: ParamState, key: string, next: boolean, reason: string): ParamAdjustment | null {
  const current = (params as ParamState)[key]?.value;
  if (typeof current !== "boolean" || current === next) {
    return null;
  }
  return { paramKey: key, from: current, to: next, reason };
}

/**
 * 按评审问题生成调整。
 *
 * @param report 评审报告
 * @param params 当前参数
 * @returns 调整列表
 */
export function buildAdjustments(report: EvaluationReport, params: ParamState): ParamAdjustment[] {
  const adjustments: ParamAdjustment[] = [];
  for (const issue of report.issues) {
    let adjustment: ParamAdjustment | null = null;
    if (issue.code === "LUFS_MISS") {
      adjustment = numericAdjustment(params, "loudness.targetLufs", issue.threshold - issue.value, "修正响度偏差");
    } else if (issue.code === "TRUE_PEAK_OVER") {
      adjustment = numericAdjustment(params, "loudness.targetTruePeakDbtp", -0.3, "降低真峰值目标");
    } else if (issue.code === "LRA_LOSS") {
      adjustment = numericAdjustment(params, "dynamics.maxBoostDb", -1, "减少动态压缩");
    } else if (issue.code === "MUD_NOT_REDUCED") {
      adjustment = numericAdjustment(params, "eq.step", 0.05, "增强 EQ 修正强度");
    } else if (issue.code === "HARSH_NOT_REDUCED") {
      adjustment = numericAdjustment(params, "deEsser.rangeDb", -1, "增加去齿音衰减");
    } else if (issue.code === "CORRELATION_DROP" || issue.code === "MONO_LOSS") {
      adjustment = numericAdjustment(params, "stereo.width", -10, "收窄立体声宽度");
    } else if (issue.code === "CLIPPING_ADDED") {
      adjustment = numericAdjustment(params, "peak.softClipCeiling", -0.02, "降低软削波上限");
    } else if (issue.code === "DC_ADDED") {
      adjustment = booleanAdjustment(params, "peak.dcRemoval", true, "启用 DC 去除");
    } else if (issue.code === "NOISE_FLOOR_RISE") {
      adjustment = booleanAdjustment(params, "denoise.enabled", true, "启用降噪");
    } else if (issue.code === "TRANSIENT_LOSS") {
      adjustment = booleanAdjustment(params, "transient.enabled", true, "启用瞬态整形");
    } else if (issue.code === "REFERENCE_WORSE") {
      adjustment = booleanAdjustment(params, "reference.enabled", false, "关闭参考匹配");
    }
    if (adjustment) {
      adjustments.push(adjustment);
    }
  }
  return adjustments;
}

/**
 * 应用调整，返回新参数状态。
 *
 * @param params 参数
 * @param adjustments 调整
 * @returns 新参数
 */
export function applyAdjustments(params: ParamState, adjustments: readonly ParamAdjustment[]): ParamState {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(params)) {
    next[key] = { value: entry.value, source: entry.source, reason: entry.reason };
  }
  for (const adjustment of adjustments) {
    const previous = next[adjustment.paramKey];
    if (!previous) {
      continue;
    }
    const updated: ParamValue = {
      value: adjustment.to,
      source: "derived",
      reason: adjustment.reason,
    };
    next[adjustment.paramKey] = updated;
  }
  return next;
}

/** 自评循环选项。 */
export interface CritiqueOptions {
  /** 初始参数。 */
  readonly params: ParamState;
  /** 评审函数。 */
  readonly evaluate: (params: ParamState) => EvaluationReport;
  /** 最大轮次（≤4）。 */
  readonly maxRounds?: number;
}

/** 自评结果。 */
export interface CritiqueOutcome {
  /** 是否收敛到 pass。 */
  readonly converged: boolean;
  /** 最终参数。 */
  readonly params: ParamState;
  /** 最后一轮评审。 */
  readonly report: EvaluationReport;
  /** 实际轮次。 */
  readonly rounds: number;
}

/**
 * 运行自评循环；连续 2 轮无提升或超过 4 轮即停止。
 *
 * @param options 选项
 * @returns 结果
 */
export function runCritiqueLoop(options: CritiqueOptions): CritiqueOutcome {
  const maxRounds = Math.max(1, Math.min(4, options.maxRounds ?? 4));
  let params = options.params;
  let report = options.evaluate(params);
  let lastScore = Number.NEGATIVE_INFINITY;
  let stagnant = 0;
  for (let round = 1; round <= maxRounds; round += 1) {
    if (report.pass) {
      return { converged: true, params, report, rounds: round - 1 };
    }
    if (report.score <= lastScore + 0.001) {
      stagnant += 1;
    } else {
      stagnant = 0;
    }
    lastScore = report.score;
    if (stagnant >= 2 || round === maxRounds) {
      break;
    }
    const adjustments = buildAdjustments(report, params);
    if (adjustments.length === 0) {
      break;
    }
    params = applyAdjustments(params, adjustments);
    report = options.evaluate(params);
  }
  return { converged: report.pass, params, report, rounds: maxRounds };
}
