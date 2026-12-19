/**
 * 12 条诊断规则（产品轨扩充为 30 条）。
 *
 * 每条规则接收 MeasurementResult，触发时返回 DiagnosisFinding，否则返回 null。
 * 规则按类别拆分在 rules-core.ts 与 rules-repair.ts，这里只做汇总与类型约束。
 */
import { CORE_RULES } from "./rules-core";
import { REPAIR_RULES } from "./rules-repair";
import type { DiagnosisRule } from "./rules-shared";
import type { DiagnosisCode } from "./types";

export type { DiagnosisRule } from "./rules-shared";

/** 全部规则，按诊断码索引。 */
export const RULES: Record<DiagnosisCode, DiagnosisRule> = {
  ...CORE_RULES,
  ...REPAIR_RULES,
};
