/**
 * 指标变化与验证报告。
 */
import type { MeasurementResult } from "../measure/types";
import { computeMatchGainDb } from "./loudness-match";
import type { MetricDelta, MetricDirection, MetricStatus, VerifyOptions, VerifyReport } from "./types";

/**
 * 构造指标项。
 *
 * @param key 键
 * @param label 标签
 * @param before 处理前
 * @param after 处理后
 * @param unit 单位
 * @param direction 方向
 * @param status 状态
 * @returns 指标项
 */
function metric(
  key: string,
  label: string,
  before: number,
  after: number,
  unit: string,
  direction: MetricDirection,
  status: MetricStatus,
): MetricDelta {
  return { key, label, before, after, delta: after - before, unit, direction, status };
}

/**
 * 任意输入含 NaN 时返回 fail。
 *
 * @param values 输入
 * @returns 是否含 NaN
 */
function hasNaN(...values: number[]): boolean {
  return values.some((value) => Number.isNaN(value));
}

/**
 * LUFS 状态：与目标误差 ≤0.3 pass，≤0.6 warn，否则 fail。
 *
 * @param after 处理后 LUFS
 * @param target 目标 LUFS
 * @returns 状态
 */
function lufsStatus(after: number, target: number): MetricStatus {
  if (hasNaN(after, target)) {
    return "fail";
  }
  const error = Math.abs(after - target);
  if (error <= 0.3) {
    return "pass";
  }
  if (error <= 0.6) {
    return "warn";
  }
  return "fail";
}

/**
 * LRA 状态：处理后不低于处理前 pass；原值 <6 LU 或轻微下降 warn；下降超过 1 LU fail。
 *
 * @param before 处理前
 * @param after 处理后
 * @returns 状态
 */
function lraStatus(before: number, after: number): MetricStatus {
  if (hasNaN(before, after)) {
    return "fail";
  }
  if (before < 6) {
    return "warn";
  }
  if (after >= before) {
    return "pass";
  }
  if (after >= before - 1) {
    return "warn";
  }
  return "fail";
}

/**
 * 真峰值状态：≤target+0.1 pass，≤target+0.5 warn，否则 fail。
 *
 * @param after 处理后 dBTP
 * @param target 目标 dBTP
 * @returns 状态
 */
function truePeakStatus(after: number, target: number): MetricStatus {
  if (hasNaN(after, target)) {
    return "fail";
  }
  if (after <= target + 0.1) {
    return "pass";
  }
  if (after <= target + 0.5) {
    return "warn";
  }
  return "fail";
}

/**
 * 越低越好：下降 pass，上升 ≤0.5 warn，否则 fail。
 *
 * @param before 处理前
 * @param after 处理后
 * @returns 状态
 */
function lowerStatus(before: number, after: number): MetricStatus {
  if (hasNaN(before, after)) {
    return "fail";
  }
  if (after < before) {
    return "pass";
  }
  if (after <= before + 0.5) {
    return "warn";
  }
  return "fail";
}

/**
 * 高频上限：不低于处理前 pass，否则 warn；NaN 为 fail。
 *
 * @param before 处理前
 * @param after 处理后
 * @returns 状态
 */
function hfStatus(before: number, after: number): MetricStatus {
  if (hasNaN(before, after)) {
    return "fail";
  }
  return after >= before ? "pass" : "warn";
}

/**
 * 相关性：不低于处理前 -0.05 pass，不低于 -0.15 warn，否则 fail。
 *
 * @param before 处理前
 * @param after 处理后
 * @returns 状态
 */
function correlationStatus(before: number, after: number): MetricStatus {
  if (hasNaN(before, after)) {
    return "fail";
  }
  if (after >= before - 0.05) {
    return "pass";
  }
  if (after >= before - 0.15) {
    return "warn";
  }
  return "fail";
}

/**
 * 生成验证报告。
 *
 * @param before 处理前测量
 * @param after 处理后测量
 * @param options 验证选项
 * @returns 验证报告
 */
export function buildVerifyReport(
  before: MeasurementResult,
  after: MeasurementResult,
  options: VerifyOptions,
): VerifyReport {
  const preserve = options.loudnessMode === "preserve";
  const expected = preserve ? Math.max(before.lufs, after.lufs) : options.targetLufs;
  const status =
    options.loudnessMode === "off" && Number.isFinite(after.lufs) ? "pass" : lufsStatus(after.lufs, expected);
  const metrics: MetricDelta[] = [
    metric("lufs", "综合响度", before.lufs, after.lufs, "LUFS", preserve ? "higher" : "target", status),
    metric("lra", "动态范围", before.lra, after.lra, "LU", "higher", lraStatus(before.lra, after.lra)),
    metric(
      "truePeak",
      "真峰值",
      before.truePeakDbtp,
      after.truePeakDbtp,
      "dBTP",
      "lower",
      truePeakStatus(after.truePeakDbtp, options.targetTruePeakDbtp),
    ),
    metric("mud", "低中频堆积", before.mudDb, after.mudDb, "dB", "lower", lowerStatus(before.mudDb, after.mudDb)),
    metric(
      "harsh",
      "高频刺耳",
      before.harshDb,
      after.harshDb,
      "dB",
      "lower",
      lowerStatus(before.harshDb, after.harshDb),
    ),
    metric(
      "hfCutoff",
      "高频上限",
      before.hfCutoffHz,
      after.hfCutoffHz,
      "Hz",
      "higher",
      hfStatus(before.hfCutoffHz, after.hfCutoffHz),
    ),
    metric(
      "correlation",
      "立体声相关",
      before.correlation,
      after.correlation,
      "ratio",
      "target",
      correlationStatus(before.correlation, after.correlation),
    ),
  ];

  let overallStatus: MetricStatus = "pass";
  if (metrics.some((item) => item.status === "fail")) {
    overallStatus = "fail";
  } else if (metrics.some((item) => item.status === "warn")) {
    overallStatus = "warn";
  }

  return {
    schemaVersion: 1,
    loudnessMatchGainDb: computeMatchGainDb(before.lufs, after.lufs),
    metrics,
    overallStatus,
  };
}
