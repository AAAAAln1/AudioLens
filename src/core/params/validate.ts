/**
 * 参数校验：单值、状态、交叉约束与钳制。
 */
import { PARAM_SCHEMA, PARAM_SCHEMA_MAP } from "./schema/index";
import type { ParamDefinition, ParamState, ParamValue, ValidationResult } from "./types";

const SOURCES = ["default", "derived", "model", "user"];

/**
 * 深度比较两个参数值。
 *
 * @param a 值 A
 * @param b 值 B
 * @returns 是否相等
 */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  }
  return a === b;
}

/**
 * 校验单个参数值。
 *
 * @param definition 参数定义
 * @param value 待校验值
 * @returns 校验结果
 */
export function validateValue(definition: ParamDefinition, value: unknown): ValidationResult {
  if (definition.type === "number") {
    if (typeof value !== "number") {
      return { ok: false, code: "TYPE", message: "必须为数字" };
    }
    if (!Number.isFinite(value)) {
      return { ok: false, code: "NON_FINITE", message: "不允许 NaN/Infinity" };
    }
    if (definition.min !== undefined && value < definition.min) {
      return { ok: false, code: "RANGE", message: `小于最小值 ${definition.min}` };
    }
    if (definition.max !== undefined && value > definition.max) {
      return { ok: false, code: "RANGE", message: `大于最大值 ${definition.max}` };
    }
    if (definition.step !== undefined && definition.min !== undefined && definition.step > 0) {
      // 默认值可能是权威的非网格值（如 0.707），允许其直接通过。
      if (!valuesEqual(value, definition.default)) {
        const steps = (value - definition.min) / definition.step;
        const nearest = Math.round(steps);
        if (Math.abs(steps - nearest) > 1e-6) {
          return { ok: false, code: "STEP", message: `不符合步长 ${definition.step}` };
        }
      }
    }
    return { ok: true };
  }
  if (definition.type === "boolean") {
    if (typeof value !== "boolean") {
      return { ok: false, code: "TYPE", message: "必须为布尔值" };
    }
    return { ok: true };
  }
  if (definition.type === "enum") {
    if (typeof value !== "string") {
      return { ok: false, code: "TYPE", message: "必须为字符串枚举" };
    }
    if (!definition.options || !definition.options.includes(value)) {
      return { ok: false, code: "ENUM", message: "不在枚举选项中" };
    }
    return { ok: true };
  }
  if (definition.type === "string") {
    if (typeof value !== "string") {
      return { ok: false, code: "TYPE", message: "必须为字符串" };
    }
    return { ok: true };
  }
  if (!Array.isArray(value)) {
    return { ok: false, code: "TYPE", message: "必须为数组" };
  }
  if (value.length !== 17) {
    return { ok: false, code: "ARRAY_LENGTH", message: "数组长度必须为 17" };
  }
  for (let i = 0; i < value.length; i += 1) {
    const element = value[i];
    if (typeof element !== "number" || !Number.isFinite(element)) {
      return { ok: false, code: "NON_FINITE", message: `第 ${i} 项不是有限数字` };
    }
    if (definition.min !== undefined && element < definition.min) {
      return { ok: false, code: "RANGE", message: `第 ${i} 项小于最小值 ${definition.min}` };
    }
    if (definition.max !== undefined && element > definition.max) {
      return { ok: false, code: "RANGE", message: `第 ${i} 项大于最大值 ${definition.max}` };
    }
  }
  return { ok: true };
}

/**
 * 校验 9 条交叉约束。
 *
 * @param state 参数状态
 * @returns 违反项列表（空表示全部通过）
 */
export function validateCrossConstraints(state: ParamState): string[] {
  const violations: string[] = [];
  const numberValue = (key: string): number => Number(state[key]?.value ?? 0);
  const stringValue = (key: string): string => String(state[key]?.value ?? "");
  const arrayValue = (key: string): number[] => {
    const value = state[key]?.value;
    return Array.isArray(value) ? (value as number[]) : [];
  };

  if (state["loudness.enabled"]?.value === true && numberValue("loudness.targetTruePeakDbtp") > -1.0) {
    violations.push("loudness.targetTruePeakDbtp 必须 ≤ -1.0");
  }
  if (numberValue("peak.softClipCeiling") >= 0.95 && numberValue("peak.limiterMarginDb") < 0.8) {
    violations.push("peak.limiterMarginDb 必须 ≥ 0.8 当软削波上限 ≥ 0.95");
  }
  if (numberValue("dynamics.maxBoostDb") > 6.0) {
    violations.push("dynamics.maxBoostDb 必须 ≤ 6.0");
  }
  if (
    state["filter.lowPassEnabled"]?.value === true &&
    numberValue("filter.highPassHz") >= numberValue("filter.lowPassHz")
  ) {
    violations.push("filter.highPassHz 必须小于 filter.lowPassHz");
  }
  const crossover = arrayValue("dynamics.crossoverHz");
  if (
    !(Number(crossover[0] ?? 0) < Number(crossover[1] ?? 0) && Number(crossover[1] ?? 0) < Number(crossover[2] ?? 0))
  ) {
    violations.push("dynamics.crossoverHz 前 3 项必须严格递增");
  }
  const boost = arrayValue("eq.maxBoost");
  const cut = arrayValue("eq.maxCut");
  if (boost.length !== 17 || cut.length !== 17) {
    violations.push("eq.maxBoost 与 eq.maxCut 长度必须为 17");
  } else if (boost.some((value) => value < 0) || cut.some((value) => value < 0)) {
    violations.push("eq.maxBoost 与 eq.maxCut 不得为负");
  }
  if (stringValue("output.bitDepth") === "16" && stringValue("output.dither") !== "tpdf") {
    violations.push("16-bit 输出必须使用 tpdf 抖动");
  }
  if (stringValue("global.processingMode") === "preview" && numberValue("eq.iterations") > 1) {
    violations.push("preview 模式下 eq.iterations 必须 ≤ 1");
  }
  if (stringValue("output.bitDepth") === "32" && stringValue("output.dither") !== "none") {
    violations.push("32-bit 输出必须关闭抖动");
  }
  return violations;
}

/**
 * 校验整个参数状态。
 *
 * @param state 参数状态
 * @returns 校验结果
 */
export function validateState(state: ParamState): ValidationResult {
  for (const key of Object.keys(state)) {
    if (!PARAM_SCHEMA_MAP[key]) {
      return { ok: false, code: "PARAM_UNKNOWN_KEY", message: `未知参数键：${key}` };
    }
  }
  for (const definition of PARAM_SCHEMA) {
    const entry = state[definition.key];
    if (!entry) {
      return { ok: false, code: "PARAM_MISSING", message: `缺少参数：${definition.key}` };
    }
    if (!SOURCES.includes(entry.source)) {
      return { ok: false, code: "PARAM_SOURCE", message: `参数来源非法：${definition.key}` };
    }
    if (entry.reason !== null && typeof entry.reason !== "string") {
      return { ok: false, code: "PARAM_REASON", message: `参数理由非法：${definition.key}` };
    }
    const result = validateValue(definition, entry.value);
    if (!result.ok) {
      return { ok: false, code: result.code, message: `${definition.key}: ${result.message}` };
    }
  }
  const violations = validateCrossConstraints(state);
  if (violations.length > 0) {
    return { ok: false, code: "CROSS_CONSTRAINT", message: violations.join("; ") };
  }
  return { ok: true };
}

/**
 * 把数值钳制到定义范围。
 *
 * @param definition 参数定义
 * @param value 原值
 * @returns 钳制后的值
 */
export function clampValue(definition: ParamDefinition, value: unknown): unknown {
  if (definition.type === "number") {
    const fallback = typeof definition.default === "number" ? definition.default : (definition.min ?? 0);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return fallback;
    }
    const min = definition.min ?? Number.NEGATIVE_INFINITY;
    const max = definition.max ?? Number.POSITIVE_INFINITY;
    return Math.min(max, Math.max(min, value));
  }
  if (definition.type === "array17") {
    const source = Array.isArray(value) ? value : [];
    const defaultArray = Array.isArray(definition.default) ? (definition.default as number[]) : [];
    const result: number[] = [];
    for (let i = 0; i < 17; i += 1) {
      const element = source[i];
      if (typeof element !== "number" || !Number.isFinite(element)) {
        result.push(defaultArray[i] ?? 0);
        continue;
      }
      const min = definition.min ?? Number.NEGATIVE_INFINITY;
      const max = definition.max ?? Number.POSITIVE_INFINITY;
      result.push(Math.min(max, Math.max(min, element)));
    }
    return result;
  }
  return value;
}

/**
 * 钳制整个状态，返回新状态与被钳制的键。
 *
 * @param state 参数状态
 * @returns 新状态与被钳制键
 */
export function clampState(state: ParamState): { state: ParamState; clampedKeys: string[] } {
  const next: ParamState = {};
  const clampedKeys: string[] = [];
  for (const definition of PARAM_SCHEMA) {
    const entry = state[definition.key];
    if (!entry) {
      continue;
    }
    const clamped = clampValue(definition, entry.value);
    if (!valuesEqual(clamped, entry.value)) {
      clampedKeys.push(definition.key);
    }
    const value: ParamValue = { value: clamped, source: entry.source, reason: entry.reason };
    next[definition.key] = value;
  }
  for (const key of Object.keys(state)) {
    const entry = state[key];
    if (entry && !PARAM_SCHEMA_MAP[key]) {
      next[key] = entry;
    }
  }
  return { state: next, clampedKeys };
}
