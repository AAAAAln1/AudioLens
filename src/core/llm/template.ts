/**
 * 确定性模板降级：解释诊断并输出参数。
 *
 * 不抛异常；任何异常都返回默认参数与通用解释。
 */
import { MESSAGE_TEXT } from "../diagnose/messageKeys";
import type { DiagnosisFinding, DiagnosisReport } from "../diagnose/types";
import type { MeasurementResult } from "../measure/types";
import { createDefaultState } from "../params/defaults";
import { PARAM_KEYS, PARAM_SCHEMA_MAP } from "../params/schema/index";
import type { ParamDefinition, ParamState } from "../params/types";
import { clampValue, validateState, validateValue } from "../params/validate";
import type { TranslationRequest, TranslationResult } from "./types";

/** 模板变更集合。 */
export interface TemplateSuggestion {
  /** 参数变更（仅变更键）。 */
  readonly params: Record<string, unknown>;
  /** 参数理由。 */
  readonly reasons: Record<string, string>;
  /** 警告与不可修说明。 */
  readonly warnings: string[];
}

/**
 * 数值格式化。
 *
 * @param value 数值
 * @returns 文本
 */
function formatNumber(value: number): string {
  if (Math.abs(value) >= 100) {
    return value.toFixed(0);
  }
  if (Math.abs(value) >= 1) {
    return value.toFixed(2);
  }
  return value.toFixed(3);
}

/**
 * 解释单条发现，必须包含实测值、阈值、单位。
 *
 * @param finding 发现项
 * @returns 中文解释
 */
export function explainFinding(finding: DiagnosisFinding): string {
  const detail = MESSAGE_TEXT[finding.code].detail;
  return `${detail}实测 ${formatNumber(finding.measuredValue)}${finding.unit}，阈值 ${formatNumber(
    finding.threshold,
  )}${finding.unit}。`;
}

/**
 * 按参数步长量化数值。
 *
 * @param definition 定义
 * @param value 值
 * @returns 量化并钳制后的值
 */
function quantizeNumber(definition: ParamDefinition, value: number): number {
  let result = value;
  if (definition.step !== undefined && definition.step > 0 && definition.min !== undefined) {
    const steps = Math.round((result - definition.min) / definition.step);
    result = definition.min + steps * definition.step;
  }
  const clamped = clampValue(definition, result);
  return typeof clamped === "number" ? Number(clamped.toFixed(6)) : value;
}

/**
 * 生成参数建议。
 *
 * @param diagnosis 诊断报告
 * @param measurement 测量结果
 * @returns 建议
 */
export function suggestParams(diagnosis: DiagnosisReport, measurement: MeasurementResult): TemplateSuggestion {
  const params: Record<string, unknown> = {};
  const reasons: Record<string, string> = {};
  const warnings: string[] = [];
  const target = [...((createDefaultState()["eq.target"]?.value as number[] | undefined) ?? [])];
  const maxBoost = [...((createDefaultState()["eq.maxBoost"]?.value as number[] | undefined) ?? [])];
  const has = (code: DiagnosisFinding["code"]): DiagnosisFinding | undefined =>
    diagnosis.findings.find((finding) => finding.code === code);

  if (has("TONE_MUD")) {
    const amount = Math.min(6, Math.max(0, (measurement.mudDb - 6) * 0.8));
    if (amount > 0) {
      for (const index of [6, 7]) {
        target[index] = Math.max(-20, (target[index] ?? 0) - amount);
      }
      params["eq.target"] = target;
      reasons["eq.target"] = `低中频堆积，降低 220–420Hz 目标 ${amount.toFixed(2)} dB`;
    }
  }
  const harsh = has("TONE_HARSH");
  if (harsh) {
    const amount = Math.min(6, Math.max(0, (measurement.harshDb - 4) * 0.8));
    if (amount > 0) {
      for (const index of [12, 13]) {
        target[index] = Math.max(-20, (target[index] ?? 0) - amount);
      }
      params["eq.target"] = target;
      reasons["eq.target"] = `高频刺耳，降低 1900–4200Hz 目标 ${amount.toFixed(2)} dB`;
    }
    params["deEsser.enabled"] = true;
    const deEssDb = -Math.round(Math.min(8, (measurement.harshDb - 4) * 0.5 + 2) * 2) / 2;
    params["deEsser.rangeDb"] = deEssDb;
    reasons["deEsser.rangeDb"] = "高频刺耳，增加去齿音衰减";
  }
  if (has("TONE_LOW_NULL")) {
    for (const index of [2, 3]) {
      maxBoost[index] = Math.min(6, (maxBoost[index] ?? 0) + 1.5);
    }
    params["eq.maxBoost"] = maxBoost;
    reasons["eq.maxBoost"] = "低频空缺，提高 60–120Hz 最大提升 1.5 dB";
  }
  if (has("DYNAMIC_CRUSHED")) {
    params["dynamics.maxBoostDb"] = 2;
    params["eq.iterations"] = 3;
    reasons["dynamics.maxBoostDb"] = "动态已被压扁，降低动态提升";
    reasons["eq.iterations"] = "动态不可逆，增加均衡迭代以稳定音色";
    warnings.push("DYNAMIC_IRREVERSIBLE");
  }
  if (has("DYNAMIC_WIDE")) {
    params["dynamics.maxBoostDb"] = 1;
    reasons["dynamics.maxBoostDb"] = "动态偏宽，降低动态提升";
  }
  if (has("ARTIFACT_CLIPPING")) {
    params["peak.declip"] = true;
    params["peak.peakIterations"] = 6;
    reasons["peak.declip"] = "存在削波，启用削波修复";
    reasons["peak.peakIterations"] = "存在削波，提高峰值迭代轮数";
  }
  if (has("ARTIFACT_HF_CUTOFF")) {
    params["eq.onlyCut"] = true;
    reasons["eq.onlyCut"] = "高频被切断，只做减法均衡";
    for (const index of [15, 16]) {
      maxBoost[index] = 0;
    }
    params["eq.maxBoost"] = maxBoost;
    reasons["eq.maxBoost"] = "高频被切断，禁止对 6.2kHz 以上做提升";
    warnings.push("NEEDS_BWE");
  }
  if (has("ARTIFACT_DC")) {
    params["peak.dcRemoval"] = true;
    reasons["peak.dcRemoval"] = "存在直流偏移，启用 DC 去除";
  }
  if (has("STEREO_PHASE")) {
    params["filter.monoBelowEnabled"] = true;
    params["filter.monoBelowHz"] = 150;
    reasons["filter.monoBelowEnabled"] = "立体声相关过低，低频单声道化";
    reasons["filter.monoBelowHz"] = "立体声相关过低，150Hz 以下折叠为单声道";
  }
  const noted = new Set<string>();
  for (const finding of diagnosis.findings) {
    const needsNote =
      finding.repairability === "irreversible" ||
      finding.repairability === "unrepairable" ||
      finding.repairability === "needs_bwe" ||
      finding.code === "PERFORMANCE_REGULAR" ||
      finding.code === "SILENCE_RATIO" ||
      finding.code === "DYNAMIC_OK";
    if (needsNote && !noted.has(finding.code)) {
      noted.add(finding.code);
      warnings.push(`NO_PARAM_CHANGE:${finding.code}:${explainFinding(finding)}`);
    }
  }
  return { params, reasons, warnings };
}

/**
 * 模板翻译：返回全量参数、理由与警告。
 *
 * @param request 翻译请求
 * @returns 翻译结果
 */
export function templateTranslate(request: TranslationRequest): TranslationResult {
  const defaults = createDefaultState();
  try {
    const suggestion = suggestParams(request.diagnosis, request.measurement);
    const state: ParamState = { ...defaults };
    const accepted: Record<string, unknown> = {};
    const reasons: Record<string, string> = {};
    const clampedKeys: string[] = [];
    for (const [key, rawValue] of Object.entries(suggestion.params)) {
      const definition = PARAM_SCHEMA_MAP[key];
      if (!definition) {
        continue;
      }
      let value = rawValue;
      if (definition.type === "number" && typeof value === "number") {
        const quantized = quantizeNumber(definition, value);
        if (quantized !== value) {
          clampedKeys.push(key);
        }
        value = quantized;
      } else {
        const clamped = clampValue(definition, value);
        if (JSON.stringify(clamped) !== JSON.stringify(value)) {
          clampedKeys.push(key);
        }
        value = clamped;
      }
      const validation = validateValue(definition, value);
      if (!validation.ok) {
        continue;
      }
      const reason = suggestion.reasons[key];
      if (typeof reason !== "string" || reason.length === 0) {
        continue;
      }
      state[key] = { value, source: "derived", reason };
      accepted[key] = value;
      reasons[key] = reason;
    }
    const stateResult = validateState(state);
    if (!stateResult.ok) {
      return fallbackResult(defaults, ["TEMPLATE_FALLBACK"]);
    }
    const params: Record<string, unknown> = {};
    for (const key of PARAM_KEYS) {
      params[key] = state[key]?.value;
    }
    const missingKeys = PARAM_KEYS.filter((key) => !(key in accepted));
    return {
      schemaVersion: 1,
      params,
      reasons,
      confidence: 0.5,
      mode: "template",
      warnings: suggestion.warnings,
      changedKeys: Object.keys(accepted),
      missingKeys,
      clampedKeys: Array.from(new Set(clampedKeys)),
    };
  } catch {
    return fallbackResult(defaults, ["TEMPLATE_FALLBACK"]);
  }
}

/**
 * 构造兜底结果。
 *
 * @param defaults 默认状态
 * @param warnings 警告
 * @returns 翻译结果
 */
function fallbackResult(defaults: ParamState, warnings: string[]): TranslationResult {
  const params: Record<string, unknown> = {};
  for (const key of PARAM_KEYS) {
    params[key] = defaults[key]?.value;
  }
  return {
    schemaVersion: 1,
    params,
    reasons: {},
    confidence: 0.2,
    mode: "template",
    warnings,
    changedKeys: [],
    missingKeys: [...PARAM_KEYS],
    clampedKeys: [],
  };
}
