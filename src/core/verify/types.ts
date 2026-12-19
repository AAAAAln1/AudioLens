/**
 * 验证层类型：指标变化与验证报告。
 */

/** 指标方向。 */
export type MetricDirection = "lower" | "higher" | "target";

/** 指标状态。 */
export type MetricStatus = "pass" | "warn" | "fail";

/** 单项指标变化。 */
export interface MetricDelta {
  /** 指标键。 */
  readonly key: string;
  /** 中文标签。 */
  readonly label: string;
  /** 处理前。 */
  readonly before: number;
  /** 处理后。 */
  readonly after: number;
  /** 变化量（after - before）。 */
  readonly delta: number;
  /** 单位。 */
  readonly unit: string;
  /** 方向。 */
  readonly direction: MetricDirection;
  /** 状态。 */
  readonly status: MetricStatus;
}

/** 验证报告。 */
export interface VerifyReport {
  /** Schema 版本。 */
  readonly schemaVersion: 1;
  /** 等响度对齐增益 dB。 */
  readonly loudnessMatchGainDb: number;
  /** 指标列表。 */
  readonly metrics: MetricDelta[];
  /** 总状态。 */
  readonly overallStatus: MetricStatus;
}

/** 验证选项。 */
export interface VerifyOptions {
  readonly loudnessMode?: "preserve" | "fixed" | "off";
  /** 目标 LUFS。 */
  readonly targetLufs: number;
  /** 目标真峰值。 */
  readonly targetTruePeakDbtp: number;
}
