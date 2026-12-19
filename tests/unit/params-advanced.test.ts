import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../src/core/params/defaults";
import { PARAM_SCHEMA } from "../../src/core/params/schema/index";
import { validateState } from "../../src/core/params/validate";

describe("产品参数扩展", () => {
  it("参数总数 ≥ 105 且高级模块齐备", () => {
    expect(PARAM_SCHEMA.length).toBeGreaterThanOrEqual(105);
    const keys = new Set(PARAM_SCHEMA.map((definition) => definition.key));
    for (const key of [
      "dynamicEq.enabled",
      "dynamicEq.band6.releaseSamples",
      "deEsser.mode",
      "transient.sensitivity",
      "saturation.oversampling",
      "stereo.correlationGuard",
      "denoise.noisePercentile",
      "dereverb.earlyPreserveSamples",
      "reference.matchLoudness",
      "sections.clusterCount",
      "automation.smoothingSamples",
      "declip.mode",
    ]) {
      expect(keys.has(key)).toBe(true);
    }
  });

  it("默认状态通过 validateState", () => {
    const result = validateState(createDefaultState());
    expect(result.ok).toBe(true);
  });

  it("动态 EQ 6 个 band 共 48 个参数", () => {
    const bands = PARAM_SCHEMA.filter((definition) => /^dynamicEq\.band\d\./.test(definition.key));
    expect(bands).toHaveLength(48);
  });
});
