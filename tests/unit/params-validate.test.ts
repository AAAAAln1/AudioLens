import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../src/core/params/defaults";
import { PARAM_SCHEMA, PARAM_SCHEMA_MAP } from "../../src/core/params/schema/index";
import type { ParamState } from "../../src/core/params/types";
import {
  clampState,
  clampValue,
  validateCrossConstraints,
  validateState,
  validateValue,
} from "../../src/core/params/validate";

/** 设置单个参数值（直接构造状态，用于校验测试）。 */
function withValue(state: ParamState, key: string, value: unknown): ParamState {
  return { ...state, [key]: { value, source: "user", reason: null } };
}

/** 取参数定义。 */
function definition(key: string) {
  const found = PARAM_SCHEMA_MAP[key];
  if (!found) {
    throw new Error(`参数不存在：${key}`);
  }
  return found;
}

describe("单值校验", () => {
  it("数字：范围、步长、NaN 与类型", () => {
    expect(validateValue(definition("eq.iterations"), 2).ok).toBe(true);
    expect(validateValue(definition("eq.iterations"), 6).ok).toBe(false);
    expect(validateValue(definition("eq.iterations"), 2.5).ok).toBe(false);
    expect(validateValue(definition("eq.iterations"), Number.NaN).ok).toBe(false);
    expect(validateValue(definition("eq.iterations"), Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(validateValue(definition("eq.iterations"), "2").ok).toBe(false);
  });

  it("数字：默认值豁免步长，非默认值必须对齐步长", () => {
    expect(validateValue(definition("filter.highPassQ"), 0.707).ok).toBe(true);
    expect(validateValue(definition("filter.highPassQ"), 0.7).ok).toBe(true);
    expect(validateValue(definition("filter.highPassQ"), 0.723).ok).toBe(false);
    expect(validateValue(definition("diagnosis.clippingLevel"), 0.9985).ok).toBe(true);
    expect(validateValue(definition("diagnosis.clippingLevel"), 0.9986).ok).toBe(false);
  });

  it("枚举与布尔", () => {
    expect(validateValue(definition("eq.fftSize"), "4096").ok).toBe(true);
    expect(validateValue(definition("eq.fftSize"), "1024").ok).toBe(false);
    expect(validateValue(definition("eq.fftSize"), 4096).ok).toBe(false);
    expect(validateValue(definition("loudness.normalize"), true).ok).toBe(true);
    expect(validateValue(definition("loudness.normalize"), 1).ok).toBe(false);
  });

  it("array17：长度、元素范围与 NaN", () => {
    const valid = Array.from({ length: 17 }, () => 0);
    expect(validateValue(definition("eq.target"), valid).ok).toBe(true);
    expect(
      validateValue(
        definition("eq.target"),
        Array.from({ length: 16 }, () => 0),
      ).ok,
    ).toBe(false);
    const withNaN = valid.slice();
    withNaN[3] = Number.NaN;
    expect(validateValue(definition("eq.target"), withNaN).ok).toBe(false);
    const outOfRange = valid.slice();
    outOfRange[0] = 100;
    expect(validateValue(definition("eq.target"), outOfRange).ok).toBe(false);
    const belowMin = valid.slice();
    belowMin[0] = -100;
    expect(validateValue(definition("eq.target"), belowMin).ok).toBe(false);
    expect(validateValue(definition("eq.target"), "not-array").ok).toBe(false);
  });
});

describe("状态校验", () => {
  it("默认状态合法", () => {
    expect(validateState(createDefaultState())).toEqual({ ok: true });
  });

  it("未知键、缺失键、非法来源与非法理由", () => {
    const withUnknown = { ...createDefaultState(), "unknown.key": { value: 1, source: "user", reason: null } };
    expect(validateState(withUnknown).ok).toBe(false);
    const missing = createDefaultState() as ParamState;
    delete missing["eq.enabled"];
    expect(validateState(missing).ok).toBe(false);
    const badSource = withValue(createDefaultState(), "eq.enabled", true);
    badSource["eq.enabled"] = { value: true, source: "robot" as never, reason: null };
    expect(validateState(badSource).ok).toBe(false);
    const badReason = withValue(createDefaultState(), "eq.enabled", true);
    badReason["eq.enabled"] = { value: true, source: "user", reason: 42 as never };
    expect(validateState(badReason).ok).toBe(false);
  });

  it("交叉约束：9 条全部可检出", () => {
    const base = createDefaultState();
    expect(validateCrossConstraints(withValue(base, "loudness.targetTruePeakDbtp", -0.5))).not.toHaveLength(0);
    expect(
      validateCrossConstraints(withValue(withValue(base, "peak.softClipCeiling", 0.96), "peak.limiterMarginDb", 0.5)),
    ).not.toHaveLength(0);
    expect(validateCrossConstraints(withValue(base, "dynamics.maxBoostDb", 6.5))).not.toHaveLength(0);
    const filterState = withValue(withValue(base, "filter.lowPassEnabled", true), "filter.lowPassHz", 20);
    expect(validateCrossConstraints(filterState)).not.toHaveLength(0);
    const crossover = withValue(
      base,
      "dynamics.crossoverHz",
      [2000, 200, 8000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    );
    expect(validateCrossConstraints(crossover)).not.toHaveLength(0);
    const negativeBoost = withValue(base, "eq.maxBoost", [-1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(validateCrossConstraints(negativeBoost)).not.toHaveLength(0);
    const shortBoost = withValue(base, "eq.maxBoost", [0, 0, 0]);
    expect(validateCrossConstraints(shortBoost)).not.toHaveLength(0);
    const dither16 = withValue(withValue(base, "output.bitDepth", "16"), "output.dither", "none");
    expect(validateCrossConstraints(dither16)).not.toHaveLength(0);
    const preview = withValue(withValue(base, "global.processingMode", "preview"), "eq.iterations", 2);
    expect(validateCrossConstraints(preview)).not.toHaveLength(0);
    const dither32 = withValue(withValue(base, "output.bitDepth", "32"), "output.dither", "tpdf");
    expect(validateCrossConstraints(dither32)).not.toHaveLength(0);
    expect(validateCrossConstraints(base)).toHaveLength(0);
  });

  it("交叉约束合法组合通过", () => {
    let state = createDefaultState();
    state = withValue(state, "peak.softClipCeiling", 0.96);
    state = withValue(state, "peak.limiterMarginDb", 0.8);
    expect(validateCrossConstraints(state)).toHaveLength(0);
    state = withValue(withValue(state, "output.bitDepth", "16"), "output.dither", "tpdf");
    expect(validateCrossConstraints(state)).toHaveLength(0);
    state = withValue(withValue(state, "output.bitDepth", "32"), "output.dither", "none");
    expect(validateCrossConstraints(state)).toHaveLength(0);
    state = withValue(withValue(state, "global.processingMode", "preview"), "eq.iterations", 1);
    expect(validateCrossConstraints(state)).toHaveLength(0);
  });

  it("validateState 汇总交叉约束失败", () => {
    const state = withValue(withValue(createDefaultState(), "output.bitDepth", "16"), "output.dither", "none");
    const result = validateState(state);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("CROSS_CONSTRAINT");
    }
  });
});

describe("钳制", () => {
  it("数字钳制到范围，非有限值回退默认值", () => {
    expect(clampValue(definition("eq.iterations"), 99)).toBe(5);
    expect(clampValue(definition("eq.iterations"), -5)).toBe(0);
    expect(clampValue(definition("eq.iterations"), Number.NaN)).toBe(2);
    expect(clampValue(definition("eq.fftSize"), "9999")).toBe("9999");
    expect(clampValue(definition("loudness.normalize"), false)).toBe(false);
  });

  it("array17 逐元素钳制，非数组回退默认值", () => {
    const input = Array.from({ length: 17 }, (_, index) => (index === 0 ? 99 : -99));
    const clamped = clampValue(definition("eq.target"), input) as number[];
    expect(clamped[0]).toBe(5);
    expect(clamped[1]).toBe(-20);
    const fallback = clampValue(definition("eq.target"), "bad") as number[];
    expect(fallback).toHaveLength(17);
  });

  it("clampState 返回新状态与被钳制键", () => {
    const state = withValue(createDefaultState(), "eq.iterations", 99);
    const result = clampState(state);
    expect(result.clampedKeys).toContain("eq.iterations");
    expect(result.state["eq.iterations"]?.value).toBe(5);
    expect(state["eq.iterations"]?.value).toBe(99);
  });

  it("clampState 保留未知键", () => {
    const state = { ...createDefaultState(), "unknown.key": { value: 1, source: "user", reason: null } };
    const result = clampState(state);
    expect(result.state["unknown.key"]?.value).toBe(1);
  });

  it("clampState 跳过缺失键", () => {
    const state = createDefaultState() as ParamState;
    delete state["eq.enabled"];
    const result = clampState(state);
    expect(result.state["eq.enabled"]).toBeUndefined();
  });

  it("全部默认值钳制后不变", () => {
    const result = clampState(createDefaultState());
    expect(result.clampedKeys).toHaveLength(0);
    expect(PARAM_SCHEMA.length).toBeGreaterThanOrEqual(60);
  });
});
