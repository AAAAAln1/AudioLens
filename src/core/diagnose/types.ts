/**
 * 诊断码、严重度、可修性与报告类型。
 */

/** 全部诊断码（30 个：12 个参赛 + 18 个产品）。 */
export type DiagnosisCode =
  | "ARTIFACT_DC"
  | "TONE_MUD"
  | "TONE_HARSH"
  | "TONE_LOW_NULL"
  | "ARTIFACT_CLIPPING"
  | "DYNAMIC_CRUSHED"
  | "DYNAMIC_OK"
  | "DYNAMIC_WIDE"
  | "ARTIFACT_HF_CUTOFF"
  | "PERFORMANCE_REGULAR"
  | "STEREO_PHASE"
  | "SILENCE_RATIO"
  | "NOISE_FLOOR_HIGH"
  | "SNR_LOW"
  | "HUM_50"
  | "HUM_60"
  | "CLICK_DETECTED"
  | "DROPOUT_DETECTED"
  | "REVERB_HIGH"
  | "SIBILANCE_HIGH"
  | "PLOSIVE_HIGH"
  | "PHASE_COMB"
  | "STEREO_WIDTH_NARROW"
  | "STEREO_WIDTH_WIDE"
  | "MONO_COMPATIBILITY_LOW"
  | "TRANSIENT_WEAK"
  | "TRANSIENT_HARSH"
  | "SATURATION_NEEDED"
  | "REFERENCE_MISMATCH"
  | "SECTION_IMBALANCE";

/** 诊断码常量列表，顺序与处理顺序无关。 */
export const DIAGNOSIS_CODES: readonly DiagnosisCode[] = [
  "ARTIFACT_DC",
  "TONE_MUD",
  "TONE_HARSH",
  "TONE_LOW_NULL",
  "ARTIFACT_CLIPPING",
  "DYNAMIC_CRUSHED",
  "DYNAMIC_OK",
  "DYNAMIC_WIDE",
  "ARTIFACT_HF_CUTOFF",
  "PERFORMANCE_REGULAR",
  "STEREO_PHASE",
  "SILENCE_RATIO",
  "NOISE_FLOOR_HIGH",
  "SNR_LOW",
  "HUM_50",
  "HUM_60",
  "CLICK_DETECTED",
  "DROPOUT_DETECTED",
  "REVERB_HIGH",
  "SIBILANCE_HIGH",
  "PLOSIVE_HIGH",
  "PHASE_COMB",
  "STEREO_WIDTH_NARROW",
  "STEREO_WIDTH_WIDE",
  "MONO_COMPATIBILITY_LOW",
  "TRANSIENT_WEAK",
  "TRANSIENT_HARSH",
  "SATURATION_NEEDED",
  "REFERENCE_MISMATCH",
  "SECTION_IMBALANCE",
];

/** 严重度。 */
export type DiagnosisSeverity = "info" | "warning" | "critical";

/** 可修性。 */
export type Repairability = "repairable" | "irreversible" | "unrepairable" | "needs_bwe" | "needs_declip" | "none";

/** 单条诊断发现。 */
export interface DiagnosisFinding {
  /** 诊断码。 */
  readonly code: DiagnosisCode;
  /** 严重度。 */
  readonly severity: DiagnosisSeverity;
  /** 可修性。 */
  readonly repairability: Repairability;
  /** 指标名。 */
  readonly metricName: string;
  /** 实测值。 */
  readonly measuredValue: number;
  /** 阈值。 */
  readonly threshold: number;
  /** 单位。 */
  readonly unit: string;
  /** 消息键。 */
  readonly messageKey: string;
  /** 建议处理顺序。 */
  readonly suggestedOrder: number;
}

/** 汇总码。 */
export type DiagnosisSummaryCode = "HEALTHY" | "REPAIRABLE" | "IRREVERSIBLE_PRESENT" | "UNREPAIRABLE_PRESENT";

/** 诊断报告。 */
export interface DiagnosisReport {
  /** Schema 版本。 */
  readonly schemaVersion: 1;
  /** 发现项，按 suggestedOrder 升序。 */
  readonly findings: DiagnosisFinding[];
  /** 可修数量（含 needs_declip）。 */
  readonly repairableCount: number;
  /** 不可逆数量。 */
  readonly irreversibleCount: number;
  /** 修不了数量（含 needs_bwe）。 */
  readonly unrepairableCount: number;
  /** 推荐处理顺序。 */
  readonly recommendedOrder: DiagnosisCode[];
  /** 汇总码。 */
  readonly summaryCode: DiagnosisSummaryCode;
}
