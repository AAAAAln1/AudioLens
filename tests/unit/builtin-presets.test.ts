import { describe, expect, it } from "vitest";
import {
  BUILT_IN_PRESETS,
  PRESET_INTENSITIES,
  buildPresetState,
  getBuiltInPreset,
  scalePresetParams,
  validateBuiltInPresets,
} from "../../src/core/params/builtin-presets";
import { createDefaultState } from "../../src/core/params/defaults";
import { PARAM_SCHEMA_MAP } from "../../src/core/params/schema/index";
import { isParamAvailable } from "../../src/core/params/consumers";

describe("内置预设", () => {
  it("至少 10 个且全部通过 schema 与交叉约束自检", () => {
    const errors = validateBuiltInPresets();
    expect(errors).toEqual([]);
    expect(BUILT_IN_PRESETS.length).toBeGreaterThanOrEqual(10);
    expect(BUILT_IN_PRESETS.some((preset) => preset.name === "通用音质增强")).toBe(true);
    for (const preset of BUILT_IN_PRESETS) {
      expect(preset.version).toBeGreaterThanOrEqual(1);
      for (const key of Object.keys(preset.params)) {
        expect(PARAM_SCHEMA_MAP[key], `未知参数 ${key}`).toBeDefined();
        expect(isParamAvailable(key, "product"), `无消费者参数 ${key}`).toBe(true);
      }
    }
  });

  it("模板互不重复且分类齐全", () => {
    const names = new Set(BUILT_IN_PRESETS.map((preset) => preset.name));
    expect(names.size).toBe(BUILT_IN_PRESETS.length);
    const categories = new Set(BUILT_IN_PRESETS.map((preset) => preset.category));
    expect(categories.has("enhance")).toBe(true);
    expect(categories.has("voice")).toBe(true);
    expect(categories.has("repair")).toBe(true);
    expect(categories.has("broadcast")).toBe(true);
  });

  it("强度缩放有界且不破坏交叉约束", () => {
    const preset = getBuiltInPreset("general-enhance");
    expect(preset).not.toBeNull();
    if (!preset) {
      return;
    }
    const base = createDefaultState();
    for (const intensity of PRESET_INTENSITIES) {
      const scaled = scalePresetParams(preset, intensity.id);
      expect(scaled.factor).toBeGreaterThan(0);
      const { state } = buildPresetState(preset, intensity.id, base);
      expect(Object.keys(state).length).toBeGreaterThan(0);
      expect(state["loudness.targetTruePeakDbtp"]?.value).toBeLessThanOrEqual(-1);
      // 真实交叉约束：软削波上限 ≥0.95 时限幅余量必须 ≥0.8；低于该上限时允许更小余量。
      const ceiling = state["peak.softClipCeiling"]?.value as number;
      const margin = state["peak.limiterMarginDb"]?.value as number;
      expect(margin).toBeGreaterThanOrEqual(0);
      if (ceiling >= 0.95) {
        expect(margin).toBeGreaterThanOrEqual(0.8);
      }
      expect(state["dynamics.maxBoostDb"]?.value).toBeLessThanOrEqual(6);
    }
    const strong = buildPresetState(preset, "strong", base).state;
    const light = buildPresetState(preset, "light", base).state;
    const strongRange = strong["deEsser.rangeDb"]?.value as number;
    const lightRange = light["deEsser.rangeDb"]?.value as number;
    expect(Math.abs(strongRange)).toBeGreaterThanOrEqual(Math.abs(lightRange));
  });

  it("未知预设返回 null", () => {
    expect(getBuiltInPreset("nope")).toBeNull();
  });
});
