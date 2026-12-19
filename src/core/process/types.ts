/**
 * 处理结果、阶段轨迹与回调类型。
 */
import type { MeasurementResult } from "../measure/types";

/** 单阶段轨迹。 */
export interface ProcessStageTrace {
  /** 阶段名称（与固定链路一致）。 */
  readonly name: string;
  /** 输入峰值 dBFS。 */
  readonly inputPeakDb: number;
  /** 输出峰值 dBFS。 */
  readonly outputPeakDb: number;
  /** 输入 LUFS。 */
  readonly inputLufs: number;
  /** 输出 LUFS。 */
  readonly outputLufs: number;
  /** 输入真峰值 dBTP。 */
  readonly inputTruePeakDbtp: number;
  /** 输出真峰值 dBTP。 */
  readonly outputTruePeakDbtp: number;
  /** 阶段警告。 */
  readonly warnings: string[];
}

/** 处理结果。 */
export interface ProcessResult {
  /** 处理后的声道（新数组）。 */
  readonly samples: Float32Array[];
  /** 采样率。 */
  readonly sampleRate: number;
  /** 阶段轨迹。 */
  readonly stages: ProcessStageTrace[];
  /** 处理前完整测量。 */
  readonly metricsBefore: MeasurementResult;
  /** 处理后完整测量。 */
  readonly metricsAfter: MeasurementResult;
  /** 汇总警告。 */
  readonly warnings: string[];
  /** 确定性指纹（16 位十六进制）。 */
  readonly deterministicFingerprint: string;
}

/** 阶段进度回调。 */
export type ProcessStageCallback = (info: {
  /** 阶段名。 */
  readonly stageName: string;
  /** 已完成阶段数。 */
  readonly completedStages: number;
  /** 总阶段数。 */
  readonly totalStages: number;
  /** 当前块索引（分块处理时提供）。 */
  readonly chunkIndex?: number;
  /** 总块数（分块处理时提供）。 */
  readonly totalChunks?: number;
  /** 已用毫秒。 */
  readonly elapsedMs?: number;
}) => void;

/** 轻量阶段指标。 */
export interface StageMetrics {
  /** 峰值 dBFS。 */
  readonly peakDb: number;
  /** LUFS。 */
  readonly lufs: number;
  /** 真峰值 dBTP。 */
  readonly truePeakDbtp: number;
}
