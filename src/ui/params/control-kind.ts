/**
 * 参数 → 控件类型选择。
 *
 * 规则是确定性的：同一份 Schema 永远得到同一组控件类型，便于测试锁定。
 */
import type { ParamDefinition } from "../../core/params/types";

/** 控件类型。 */
export type ControlKind = "toggle" | "segmented" | "menu" | "band" | "text" | "knob" | "fader" | "stepper";

/** 使用推子的「混合 / 混合比」参数。 */
const MIX_KEYS: ReadonlySet<string> = new Set(["saturation.mix", "declip.blend", "peak.clipMix", "reference.blend"]);

/** 使用步进器的整数型单位。 */
const STEPPER_UNITS: ReadonlySet<string> = new Set(["samples", "采样点", "轮", "个", "块", "阶", "bin"]);

/** 分段控件可承载的最大选项数。 */
const SEGMENTED_MAX_OPTIONS = 5;

/**
 * 为参数定义挑选控件类型。
 *
 * @param definition 参数定义
 * @returns 控件类型
 */
export function pickControl(definition: ParamDefinition): ControlKind {
  if (definition.type === "boolean") {
    return "toggle";
  }
  if (definition.type === "enum") {
    return (definition.options?.length ?? 0) <= SEGMENTED_MAX_OPTIONS ? "segmented" : "menu";
  }
  if (definition.type === "array17") {
    return "band";
  }
  if (definition.type === "string") {
    return "text";
  }
  const { min, max, step, unit, key } = definition;
  if (min === undefined || max === undefined || step === undefined) {
    return "stepper";
  }
  if (MIX_KEYS.has(key)) {
    return "fader";
  }
  if (STEPPER_UNITS.has(unit)) {
    return "stepper";
  }
  return "knob";
}
