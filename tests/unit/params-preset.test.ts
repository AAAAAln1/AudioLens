import { describe, expect, it } from "vitest";
import limits from "../../config/limits.json";
import { createDefaultState } from "../../src/core/params/defaults";
import { deserializePreset, diffPreset, fromPreset, serializePreset, toPreset } from "../../src/core/params/preset";
import { setValue } from "../../src/core/params/store";
import type { ParamState, PresetV1 } from "../../src/core/params/types";

/** 构造一个已修改的状态。 */
function modifiedState(): ParamState {
  let state = createDefaultState();
  state = setValue(state, "loudness.targetLufs", -14, "user", "更响");
  state = setValue(state, "eq.iterations", 3, "model", "模型建议");
  return state;
}

describe("Preset", () => {
  it("往返一致：toPreset → serialize → deserialize", () => {
    const state = modifiedState();
    const preset = toPreset(state, "测试预设", "备注", "user");
    const text = serializePreset(preset);
    const imported = deserializePreset(text);
    expect(imported.preset.schemaVersion).toBe(1);
    expect(imported.preset.name).toBe("测试预设");
    expect(imported.preset.note).toBe("备注");
    expect(imported.preset.createdBy).toBe("user");
    expect(imported.filledKeys).toHaveLength(0);
    expect(imported.preset.params).toEqual(preset.params);
  });

  it("序列化按 key 字典序排序", () => {
    const preset = toPreset(modifiedState(), "排序", "", "user");
    const parsed = JSON.parse(serializePreset(preset)) as { params: Record<string, unknown> };
    const keys = Object.keys(parsed.params);
    const sorted = [...keys].sort();
    expect(keys).toEqual(sorted);
  });

  it("缺失键用默认值补齐并列出", () => {
    const preset = toPreset(modifiedState(), "缺键", "", "user");
    const params = { ...preset.params };
    delete params["eq.enabled"];
    delete params["global.uiTheme"];
    const partial = { ...preset, params } as PresetV1;
    const imported = fromPreset(partial);
    expect(imported.filledKeys.sort()).toEqual(["eq.enabled", "global.uiTheme"]);
    expect(imported.preset.params["eq.enabled"]?.value).toBe(true);
    expect(imported.preset.params["eq.enabled"]?.source).toBe("default");
    expect(imported.preset.params["global.uiTheme"]?.value).toBe("light");
  });

  it("未知键、错误版本、非法字段全部拒绝", () => {
    const preset = toPreset(modifiedState(), "x", "", "user");
    const withUnknown = {
      ...preset,
      params: { ...preset.params, "unknown.key": { value: 1, source: "user", reason: null } },
    };
    expect(() => fromPreset(withUnknown)).toThrow();
    expect(() => fromPreset({ ...preset, schemaVersion: 2 })).toThrow();
    expect(() => fromPreset({ ...preset, name: "" })).toThrow();
    expect(() => fromPreset({ ...preset, note: 1 })).toThrow();
    expect(() => fromPreset({ ...preset, createdBy: "robot" })).toThrow();
    expect(() => fromPreset({ ...preset, params: [] })).toThrow();
    expect(() => fromPreset({ ...preset, params: { "eq.enabled": 5 } })).toThrow();
    expect(() => fromPreset("not object")).toThrow();
  });

  it("参数值、来源与理由非法时拒绝", () => {
    const preset = toPreset(modifiedState(), "x", "", "user");
    const badValue = {
      ...preset,
      params: { ...preset.params, "loudness.targetLufs": { value: 0, source: "user", reason: null } },
    };
    expect(() => fromPreset(badValue)).toThrow();
    const badSource = {
      ...preset,
      params: { ...preset.params, "eq.enabled": { value: true, source: "robot", reason: null } },
    };
    expect(() => fromPreset(badSource)).toThrow();
    const badReason = {
      ...preset,
      params: { ...preset.params, "eq.enabled": { value: true, source: "user", reason: 42 } },
    };
    expect(() => fromPreset(badReason)).toThrow();
    const crossInvalid = {
      ...preset,
      params: {
        ...preset.params,
        "output.bitDepth": { value: "16", source: "user", reason: null },
        "output.dither": { value: "none", source: "user", reason: null },
      },
    };
    expect(() => fromPreset(crossInvalid)).toThrow();
  });

  it("toPreset 校验状态与字段", () => {
    const state = createDefaultState();
    expect(() => toPreset(state, "", "", "user")).toThrow();
    expect(() => toPreset(state, "x", "", "robot" as never)).toThrow();
    const broken = { ...state, "eq.enabled": { value: "yes", source: "user", reason: null } };
    expect(() => toPreset(broken, "x", "", "user")).toThrow();
  });

  it("toPreset 深拷贝数组参数", () => {
    const state = createDefaultState();
    const preset = toPreset(state, "x", "", "user");
    (preset.params["eq.target"]?.value as number[])[0] = 99;
    expect((state["eq.target"]?.value as number[])[0]).not.toBe(99);
  });

  it("deserializePreset 拒绝超大文本、非法 JSON 与过深 JSON", () => {
    expect(() => deserializePreset("a".repeat(limits.maxPresetBytes + 1))).toThrow();
    expect(() => deserializePreset("not json")).toThrow();
    let deep: unknown = 1;
    for (let i = 0; i < 12; i += 1) {
      deep = [deep];
    }
    const deepText = JSON.stringify({
      schemaVersion: 1,
      name: "deep",
      note: "",
      createdBy: "user",
      params: { "eq.target": deep },
    });
    expect(() => deserializePreset(deepText)).toThrow();
    expect(() => deserializePreset(123 as never)).toThrow();
  });

  it("diffPreset 返回变化的参数键与前后值", () => {
    const presetA = toPreset(modifiedState(), "a", "", "user");
    const presetB = fromPreset({
      ...presetA,
      params: {
        ...presetA.params,
        "loudness.targetLufs": { value: -12, source: "user", reason: "更更响" },
      },
    }).preset;
    const diffs = diffPreset(presetA, presetB);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.key).toBe("loudness.targetLufs");
    expect(diffs[0]?.before.value).toBe(-14);
    expect(diffs[0]?.after.value).toBe(-12);
    expect(diffPreset(presetA, presetA)).toHaveLength(0);
    const missingKey = { ...presetA, params: { ...presetA.params } } as PresetV1;
    delete (missingKey.params as Record<string, unknown>)["eq.enabled"];
    expect(diffPreset(presetA, missingKey)).toHaveLength(0);
  });
});
