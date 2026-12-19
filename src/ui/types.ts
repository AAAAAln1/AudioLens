/**
 * UI 共享类型。
 */
import type { MetricStatus } from "../core/verify/types";

/** 视图标识。 */
export type AppView = "import" | "diagnosis" | "parameter" | "verify" | "workspace";

/** 问题分组类型。 */
export type FindingKind = "repairable" | "irreversible" | "unrepairable";

/** 界面错误。 */
export interface UiError {
  /** 错误码。 */
  readonly code: string;
  /** 错误信息。 */
  readonly message: string;
}

/** 进度信息。 */
export interface ProgressInfo {
  /** 阶段名。 */
  readonly stageName: string;
  /** 已完成阶段数。 */
  readonly completedStages: number;
  /** 总阶段数。 */
  readonly totalStages: number;
}

/** 指标表行。 */
export interface MetricRow {
  /** 指标键。 */
  readonly key: string;
  /** 标签。 */
  readonly label: string;
  /** 处理前 / 唯一值。 */
  readonly before: number;
  /** 处理后；单值模式不提供。 */
  readonly after?: number;
  /** 变化量；单值模式不提供。 */
  readonly delta?: number;
  /** 单位。 */
  readonly unit: string;
  /** 状态；单值模式不提供。 */
  readonly status?: MetricStatus;
  /** 方向；单值模式不提供。 */
  readonly direction?: "lower" | "higher" | "target";
}

/** 频谱序列。 */
export interface SpectrumSeries {
  /** 图例名称。 */
  readonly label: string;
  /** 17 段数值。 */
  readonly values: readonly number[];
  /** 序列类型。 */
  readonly tone: "measured" | "reference" | "before" | "after";
}
