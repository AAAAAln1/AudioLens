/**
 * 诊断驱动的批量参数推导（BUG-12）。
 *
 * 依据诊断发现为单个文件生成可解释的参数覆盖：每个改动都标记来源与理由，
 * 且只写入当前产品链真实消费的参数。
 */
import type { DiagnosisCode, DiagnosisReport } from "../diagnose/types";
import { isParamAvailable } from "./consumers";
import { cloneValue } from "./defaults";
import { PARAM_SCHEMA_MAP } from "./schema/index";
import type { ParamState } from "./types";
import { validateState, validateValue } from "./validate";
import { AudioLensError } from "../errors";

/** 推导结果。 */
export interface DerivedParams {
  /** 参数状态。 */
  readonly state: ParamState;
  /** 生效的诊断码。 */
  readonly appliedCodes: readonly DiagnosisCode[];
  /** 面向用户的说明。 */
  readonly note: string;
}

/**
 * 按诊断码生成参数覆盖。
 *
 * @param code 诊断码
 * @returns 键值覆盖
 */
function patchForCode(code: DiagnosisCode): Record<string, unknown> {
  switch (code) {
    case "ARTIFACT_DC":
      return { "peak.dcRemoval": true };
    case "ARTIFACT_CLIPPING":
      return { "peak.declip": true, "peak.peakIterations": 6 };
    case "TONE_MUD":
      return { "eq.enabled": true, "eq.step": 0.95, "eq.iterations": 3 };
    case "TONE_HARSH":
    case "SIBILANCE_HIGH":
    case "PLOSIVE_HIGH":
      return { "deEsser.enabled": true, "deEsser.rangeDb": -5, "deEsser.thresholdDb": -32 };
    case "NOISE_FLOOR_HIGH":
    case "SNR_LOW":
    case "HUM_50":
    case "HUM_60":
      return { "denoise.enabled": true, "denoise.maxReductionDb": 10, "denoise.floorDb": -14 };
    case "REVERB_HIGH":
      return { "dereverb.enabled": true, "dereverb.maxReductionDb": 5 };
    case "DYNAMIC_CRUSHED":
      return { "dynamics.maxBoostDb": 2, "dynamics.enabled": true };
    case "DYNAMIC_WIDE":
      return { "dynamics.maxBoostDb": 1, "dynamics.enabled": true };
    case "TRANSIENT_WEAK":
      return { "transient.enabled": true, "transient.attackDb": 2 };
    case "TRANSIENT_HARSH":
      return { "transient.enabled": true, "transient.attackDb": -2 };
    case "SATURATION_NEEDED":
      return { "saturation.enabled": true, "saturation.driveDb": 2, "saturation.mix": 0.15 };
    case "STEREO_WIDTH_WIDE":
      return { "stereo.enabled": true, "stereo.width": 90 };
    case "STEREO_WIDTH_NARROW":
      return { "stereo.enabled": true, "stereo.width": 115 };
    case "MONO_COMPATIBILITY_LOW":
    case "STEREO_PHASE":
    case "PHASE_COMB":
      return { "stereo.enabled": true, "stereo.width": 95, "stereo.correlationGuard": true };
    case "TONE_LOW_NULL":
      return { "eq.enabled": true, "eq.step": 0.85 };
    default:
      return {};
  }
}

/**
 * 构造诊断驱动的参数状态。
 *
 * @param report 诊断报告
 * @param base 基准参数
 * @returns 推导结果
 * @throws AudioLensError 合并后违反参数约束
 */
export function deriveParamsFromDiagnosis(report: DiagnosisReport, base: ParamState): DerivedParams {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(base)) {
    next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  const appliedCodes: DiagnosisCode[] = [];
  const reasons: string[] = [];
  for (const finding of report.findings) {
    if (finding.repairability !== "repairable" && finding.repairability !== "needs_declip") {
      continue;
    }
    const patch = patchForCode(finding.code);
    let applied = false;
    for (const [key, value] of Object.entries(patch)) {
      const definition = PARAM_SCHEMA_MAP[key];
      if (!definition || !isParamAvailable(key, "product")) {
        continue;
      }
      if (!validateValue(definition, value).ok) {
        continue;
      }
      next[key] = { value: cloneValue(value), source: "derived", reason: `诊断 ${finding.code}` };
      applied = true;
    }
    if (applied) {
      appliedCodes.push(finding.code);
      reasons.push(finding.code);
    }
  }
  const validation = validateState(next);
  if (!validation.ok) {
    throw new AudioLensError("PARAM_INVALID", `诊断驱动参数非法：${validation.message}`);
  }
  const note =
    appliedCodes.length > 0 ? `诊断驱动：${Array.from(new Set(appliedCodes)).join(",")}` : "诊断驱动：无额外修复";
  return { state: next, appliedCodes: Array.from(new Set(appliedCodes)), note };
}
