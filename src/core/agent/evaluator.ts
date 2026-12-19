/**
 * 客观评审器（Phase 14）：只依据测量结果，不调用 LLM 判断音频质量。
 */
import type { MeasurementResult } from "../measure/types";
import type { EvaluationIssue, EvaluationReport, ParamAdjustment } from "./types";

/** 评审目标。 */
export interface EvaluateTarget {
  /** 目标 LUFS。 */
  readonly targetLufs: number;
  /** 目标真峰值 dBTP。 */
  readonly targetTruePeakDbtp: number;
}

/**
 * 17 段偏差均方根。
 *
 * @param measurement 测量
 * @returns 距离 dB
 */
function bandDistance(measurement: MeasurementResult): number {
  let sum = 0;
  for (const band of measurement.bands) {
    sum += band.deviationDb * band.deviationDb;
  }
  return measurement.bands.length > 0 ? Math.sqrt(sum / measurement.bands.length) : 0;
}

/**
 * 构造问题。
 *
 * @param code 失败码
 * @param metric 指标
 * @param value 实测
 * @param threshold 阈值
 * @param message 说明
 * @returns 问题
 */
function issue(code: string, metric: string, value: number, threshold: number, message: string): EvaluationIssue {
  return { code, metric, value, threshold, message };
}

/**
 * 评审处理结果。
 *
 * @param before 处理前测量
 * @param after 处理后测量
 * @param target 目标
 * @returns 评审报告
 */
export function evaluateResult(
  before: MeasurementResult,
  after: MeasurementResult,
  target: EvaluateTarget,
): EvaluationReport {
  const issues: EvaluationIssue[] = [];
  if (Math.abs(after.lufs - target.targetLufs) > 0.3) {
    issues.push(issue("LUFS_MISS", "lufs", after.lufs, target.targetLufs, "响度与目标误差超过 0.3 LU"));
  }
  if (after.truePeakDbtp > target.targetTruePeakDbtp + 0.1) {
    issues.push(
      issue("TRUE_PEAK_OVER", "truePeakDbtp", after.truePeakDbtp, target.targetTruePeakDbtp, "真峰值超过目标"),
    );
  }
  if (after.lra < before.lra - 0.3) {
    issues.push(issue("LRA_LOSS", "lra", after.lra, before.lra - 0.3, "动态范围损失超过 0.3 LU"));
  }
  if (before.mudDb > 0.5 && after.mudDb >= before.mudDb) {
    issues.push(issue("MUD_NOT_REDUCED", "mudDb", after.mudDb, before.mudDb, "低中频堆积未下降"));
  }
  if (before.harshDb > 0.5 && after.harshDb >= before.harshDb) {
    issues.push(issue("HARSH_NOT_REDUCED", "harshDb", after.harshDb, before.harshDb, "高频刺耳未下降"));
  }
  if (after.correlation < before.correlation - 0.05) {
    issues.push(
      issue("CORRELATION_DROP", "correlation", after.correlation, before.correlation - 0.05, "相关度下降超过 0.05"),
    );
  }
  if (after.clipping.count > before.clipping.count) {
    issues.push(issue("CLIPPING_ADDED", "clipping.count", after.clipping.count, before.clipping.count, "新增削波"));
  }
  if (after.dcOffset.maxAbs > 0.001) {
    issues.push(issue("DC_ADDED", "dcOffset.maxAbs", after.dcOffset.maxAbs, 0.001, "DC 超过 0.001"));
  }
  if (after.repair.noiseFloorDb > before.repair.noiseFloorDb + 1) {
    issues.push(
      issue(
        "NOISE_FLOOR_RISE",
        "repair.noiseFloorDb",
        after.repair.noiseFloorDb,
        before.repair.noiseFloorDb + 1,
        "噪声底上升超过 1dB",
      ),
    );
  }
  if (after.crestDb < before.crestDb - 1) {
    issues.push(issue("TRANSIENT_LOSS", "crestDb", after.crestDb, before.crestDb - 1, "瞬态损失超过 1dB"));
  }
  if (after.stereoBand.monoLossDb > 1) {
    issues.push(issue("MONO_LOSS", "stereoBand.monoLossDb", after.stereoBand.monoLossDb, 1, "单声道损失超过 1dB"));
  }
  const beforeDistance = bandDistance(before);
  const afterDistance = bandDistance(after);
  if (afterDistance > beforeDistance + 1e-6) {
    issues.push(issue("REFERENCE_WORSE", "bands.deviationRmsDb", afterDistance, beforeDistance, "17 段距离变差"));
  }
  const critical = issues.some(
    (entry) => entry.code === "TRUE_PEAK_OVER" || entry.code === "CLIPPING_ADDED" || entry.code === "MONO_LOSS",
  );
  const pass = !critical && issues.length <= 2;
  const score = Math.max(0, Math.min(1, 1 - issues.length / 12));
  const confidence = Math.max(0, Math.min(1, 0.5 + 0.5 * (1 - issues.length / 12)));
  const adjustments: ParamAdjustment[] = [];
  return { pass, score, issues, adjustments, confidence };
}
