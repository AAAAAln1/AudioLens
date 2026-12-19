import { describe, expect, it } from "vitest";
import { applyProposal, buildProposalState, mergeParamState } from "../../src/app/pipeline-params";
import { BUILT_IN_PRESETS, buildPresetState, getBuiltInPreset } from "../../src/core/params/builtin-presets";
import { isParamAvailable } from "../../src/core/params/consumers";
import { fromPreset, toPreset } from "../../src/core/params/preset";
import { createDefaultState, resetValue, setValue } from "../../src/core/params/store";
import { listModuleGroups } from "../../src/ui/params/module-groups";

const mode = "loudness.preserveInput";
const target = "loudness.targetLufs";

describe("输入响度保护", () => {
  it("仅产品链开放布尔开关，简单模式可见", () => {
    expect(isParamAvailable(mode, "product")).toBe(true);
    expect(isParamAvailable(mode, "competition")).toBe(false);
    expect(listModuleGroups("product").find((group) => group.module === "loudness")?.simpleKeys).toContain(mode);
    expect(listModuleGroups("competition").flatMap((group) => group.definitions.map((d) => d.key))).not.toContain(mode);
    expect(() => setValue(createDefaultState(), mode, "false")).toThrow();
  });

  it("手调包括默认数值，重置可恢复保护，真峰值不触发联动", () => {
    const base = createDefaultState();
    const manual = setValue(base, target, -16);
    expect(manual[mode]?.value).toBe(false);
    expect(base[mode]?.value).toBe(true);
    expect(resetValue(manual, target)).toEqual(base);
    expect(setValue(base, "loudness.targetTruePeakDbtp", -2)[mode]).toEqual(base[mode]);
  });

  it("普通预设保留手调及主动恢复的保护，广播明确指定交付目标", () => {
    const manual = setValue(createDefaultState(), target, -18, "user", "手动目标");
    for (const preset of BUILT_IN_PRESETS) {
      const broadcast = preset.id === "broadcast";
      expect(buildPresetState(preset, "standard").state[mode]?.value).toBe(!broadcast);
      const { state } = buildPresetState(preset, "light", manual);
      expect(state[mode]?.value).toBe(false);
      expect(state[target]?.value).toBe(broadcast ? -23 : -18);
      if (!broadcast) {
        expect(state[target]).toEqual(manual[target]);
        expect(buildPresetState(preset, "strong", setValue(manual, mode, true)).state[mode]?.value).toBe(true);
      }
    }
  });

  it("旧版缺键按来源补齐，显式开关始终优先", () => {
    const broadcast = getBuiltInPreset("broadcast");
    if (!broadcast) throw new Error("缺少广播预设");
    const manual = setValue(createDefaultState(), target, -15);
    for (const state of [createDefaultState(), manual, buildPresetState(broadcast, "standard").state]) {
      const preset = toPreset(state, "旧版", "", "user");
      delete preset.params[mode];
      const imported = fromPreset(preset);
      expect(imported.filledKeys).toEqual([mode]);
      expect(imported.preset.params[mode]?.value).toBe(state[mode]?.value);
    }
    const explicit = toPreset(setValue(manual, mode, true), "新版", "", "user");
    expect(fromPreset(explicit).preset).toEqual(explicit);
  });

  it("合法目标补丁关闭保护，显式开关与顺序无关，非法目标和竞赛链不触发", () => {
    const base = createDefaultState();
    expect(mergeParamState(base, { [target]: -14 })[mode]?.value).toBe(false);
    expect(mergeParamState(base, { [target]: -99 })[mode]?.value).toBe(true);
    expect(applyProposal(base, { [target]: -15, [mode]: false }, "derived", "competition")[mode]?.value).toBe(true);
    for (const patch of [
      { [target]: -14, [mode]: true },
      { [mode]: true, [target]: -14 },
    ]) {
      expect(mergeParamState(base, patch)[mode]?.value).toBe(true);
    }
    const proposal = { [target]: { value: -14, reason: "交付" } };
    expect(buildProposalState(proposal, "model", "product")[mode]?.value).toBe(false);
    expect(
      buildProposalState({ ...proposal, [mode]: { value: true, reason: null } }, "model", "product")[mode]?.value,
    ).toBe(true);
  });
});
