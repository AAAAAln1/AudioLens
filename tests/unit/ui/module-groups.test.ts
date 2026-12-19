import { describe, expect, it } from "vitest";
import { isParamAvailable } from "../../../src/core/params/consumers";
import { PARAM_KEYS } from "../../../src/core/params/schema/index";
import {
  EXPERT_KEYS,
  L1_CONTROLS,
  countInactiveParams,
  isSimpleKey,
  listExpertDefinitions,
  listL1Entries,
  listModuleGroups,
} from "../../../src/ui/params/module-groups";

describe("参数分组", () => {
  it("产品链：L1 + 机架 + 专家恰好覆盖全部可用参数", () => {
    const l1 = listL1Entries("product");
    const groups = listModuleGroups("product");
    const expert = listExpertDefinitions("product");
    const rendered = [
      ...l1.map((entry) => entry.definition.key),
      ...groups.flatMap((group) => group.definitions.map((definition) => definition.key)),
      ...expert.map((definition) => definition.key),
    ];
    const expected = PARAM_KEYS.filter((key) => isParamAvailable(key, "product"));
    expect(new Set(rendered).size).toBe(expected.length);
    for (const key of expected) {
      expect(rendered, key).toContain(key);
    }
    expect(new Set(rendered).size).toBe(rendered.length);
  });

  it("产品链：L1 四项、15 个模块、专家六项", () => {
    expect(listL1Entries("product").map((entry) => entry.definition.key)).toEqual([
      "loudness.targetLufs",
      "loudness.targetTruePeakDbtp",
      "eq.step",
      "dynamics.maxBoostDb",
    ]);
    expect(listModuleGroups("product")).toHaveLength(15);
    expect(listExpertDefinitions("product").map((definition) => definition.key)).toEqual(EXPERT_KEYS);
  });

  it("竞赛链：L1 含去齿音量，模块减少", () => {
    const l1 = listL1Entries("competition").map((entry) => entry.definition.key);
    expect(l1).toContain("filter.deEssAmountDb");
    expect(l1).toContain("loudness.targetTruePeakDbtp");
    expect(l1).toHaveLength(5);
    expect(listModuleGroups("competition").length).toBeLessThan(15);
  });

  it("机架参数按层级升序且不含 L1 与专家键", () => {
    const l1Keys = new Set(L1_CONTROLS.map((control) => control.key));
    const expertKeys = new Set(EXPERT_KEYS);
    for (const group of listModuleGroups("product")) {
      const tiers = group.definitions.map((definition) => definition.tier);
      expect([...tiers].sort((a, b) => a - b)).toEqual(tiers);
      for (const definition of group.definitions) {
        expect(l1Keys.has(definition.key)).toBe(false);
        expect(expertKeys.has(definition.key)).toBe(false);
        expect(definition.module).toBe(group.module);
      }
    }
  });

  it("简单模式主控键都存在于对应模块分组中", () => {
    for (const group of listModuleGroups("product")) {
      const keys = group.definitions.map((definition) => definition.key);
      for (const key of group.simpleKeys) {
        expect(keys, `${group.module} → ${key}`).toContain(key);
      }
      expect(group.simpleKeys.length).toBeGreaterThan(0);
    }
    expect(isSimpleKey("eq.iterations")).toBe(true);
    expect(isSimpleKey("eq.smoothingBins")).toBe(false);
  });

  it("不可用参数计数与消费者表一致", () => {
    const expected = PARAM_KEYS.filter((key) => !isParamAvailable(key, "product")).length;
    expect(expected).toBe(27);
    expect(countInactiveParams("product")).toBe(expected);
  });
});
