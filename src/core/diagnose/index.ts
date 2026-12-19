/**
 * 诊断入口：把 MeasurementResult 转换为 DiagnosisReport。
 */
import type { MeasurementResult } from "../measure/types";
import { RULES } from "./rules";
import { DIAGNOSIS_CODES, type DiagnosisCode, type DiagnosisReport, type DiagnosisSummaryCode } from "./types";

/**
 * 汇总码判定。
 *
 * @param repairable 可修数量
 * @param irreversible 不可逆数量
 * @param unrepairable 修不了数量
 * @returns 汇总码
 */
function summaryCode(repairable: number, irreversible: number, unrepairable: number): DiagnosisSummaryCode {
  if (unrepairable > 0) {
    return "UNREPAIRABLE_PRESENT";
  }
  if (irreversible > 0) {
    return "IRREVERSIBLE_PRESENT";
  }
  if (repairable > 0) {
    return "REPAIRABLE";
  }
  return "HEALTHY";
}

/**
 * 执行诊断。
 *
 * @param measurement 测量结果（不修改）
 * @returns 诊断报告
 */
export function diagnose(measurement: MeasurementResult): DiagnosisReport {
  const findings = [];
  for (const code of DIAGNOSIS_CODES) {
    const result = RULES[code](measurement);
    if (result) {
      findings.push(result);
    }
  }
  findings.sort((a, b) => a.suggestedOrder - b.suggestedOrder);

  let repairableCount = 0;
  let irreversibleCount = 0;
  let unrepairableCount = 0;
  const recommendedOrder: DiagnosisCode[] = [];
  for (const item of findings) {
    if (item.repairability === "repairable" || item.repairability === "needs_declip") {
      repairableCount += 1;
    } else if (item.repairability === "irreversible") {
      irreversibleCount += 1;
    } else if (item.repairability === "unrepairable" || item.repairability === "needs_bwe") {
      unrepairableCount += 1;
    }
    if (
      item.repairability === "repairable" ||
      item.repairability === "needs_declip" ||
      item.repairability === "needs_bwe" ||
      item.repairability === "irreversible"
    ) {
      recommendedOrder.push(item.code);
    }
  }

  return {
    schemaVersion: 1,
    findings,
    repairableCount,
    irreversibleCount,
    unrepairableCount,
    recommendedOrder,
    summaryCode: summaryCode(repairableCount, irreversibleCount, unrepairableCount),
  };
}
