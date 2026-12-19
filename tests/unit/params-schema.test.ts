import { describe, expect, it } from "vitest";
import { buildSchemaSummary, PARAM_KEYS, PARAM_MODULES, PARAM_SCHEMA } from "../../src/core/params/schema/index";
import { validateValue } from "../../src/core/params/validate";
import type { ParamModule } from "../../src/core/params/types";

const REQUIRED_KEYS: Record<ParamModule, string[]> = {
  eq: [
    "eq.enabled",
    "eq.target",
    "eq.maxBoost",
    "eq.maxCut",
    "eq.iterations",
    "eq.step",
    "eq.smoothingBins",
    "eq.maskingThresholdDb",
    "eq.onlyCut",
    "eq.fftSize",
  ],
  dynamics: [
    "dynamics.enabled",
    "dynamics.thresholdDb",
    "dynamics.maxBoostDb",
    "dynamics.ratio",
    "dynamics.attackSamples",
    "dynamics.releaseSamples",
    "dynamics.bandCount",
    "dynamics.crossoverHz",
    "dynamics.lookaheadSamples",
    "dynamics.stereoLink",
  ],
  loudness: [
    "loudness.enabled",
    "loudness.targetLufs",
    "loudness.targetTruePeakDbtp",
    "loudness.normalize",
    "loudness.lraProtection",
    "loudness.targetMode",
  ],
  peak: [
    "peak.softClipKnee",
    "peak.softClipCeiling",
    "peak.clipType",
    "peak.limiterMarginDb",
    "peak.peakIterations",
    "peak.declip",
    "peak.oversampling",
    "peak.dcRemoval",
  ],
  filter: [
    "filter.highPassHz",
    "filter.highPassOrder",
    "filter.highPassQ",
    "filter.lowPassEnabled",
    "filter.lowPassHz",
    "filter.lowPassQ",
    "filter.monoBelowEnabled",
    "filter.monoBelowHz",
    "filter.deEssEnabled",
  ],
  diagnosis: [
    "diagnosis.mudDb",
    "diagnosis.harshDb",
    "diagnosis.lraLow",
    "diagnosis.hfCutoffHz",
    "diagnosis.clippingLevel",
    "diagnosis.correlationMin",
    "diagnosis.resonanceMinQ",
    "diagnosis.resonanceMinGainDb",
  ],
  output: ["output.format", "output.bitDepth", "output.sampleRate", "output.dither", "output.metadataPreserve"],
  global: ["global.processingMode", "global.uiDensity", "global.showAdvanced", "global.locale"],
  dynamicEq: ["dynamicEq.enabled", "dynamicEq.bandCount", "dynamicEq.band1.frequencyHz", "dynamicEq.band6.sidechainHz"],
  deEsser: ["deEsser.enabled", "deEsser.frequencyHz", "deEsser.mode"],
  transient: ["transient.enabled", "transient.attackDb", "transient.sustainDb"],
  saturation: ["saturation.enabled", "saturation.type", "saturation.oversampling"],
  stereo: ["stereo.enabled", "stereo.width", "stereo.correlationGuard"],
  denoise: ["denoise.enabled", "denoise.mode", "denoise.maxReductionDb"],
  dereverb: ["dereverb.enabled", "dereverb.mode", "dereverb.maxReductionDb"],
  reference: ["reference.enabled", "reference.blend", "reference.matchLoudness"],
  sections: ["sections.enabled", "sections.blockSamples", "sections.clusterCount"],
  automation: ["automation.enabled", "automation.gainDb", "automation.smoothingSamples"],
};

const MODULE_MINIMUMS: Record<ParamModule, number> = {
  eq: 10,
  dynamics: 10,
  loudness: 6,
  peak: 8,
  filter: 9,
  diagnosis: 8,
  output: 5,
  global: 4,
  dynamicEq: 49,
  deEsser: 8,
  transient: 5,
  saturation: 5,
  stereo: 7,
  denoise: 6,
  dereverb: 5,
  reference: 6,
  sections: 4,
  automation: 4,
};

describe("参数 Schema", () => {
  it("参数总数不少于 60 且键唯一", () => {
    expect(PARAM_SCHEMA.length).toBeGreaterThanOrEqual(60);
    const keys = new Set(PARAM_KEYS);
    expect(keys.size).toBe(PARAM_SCHEMA.length);
    expect(PARAM_KEYS.length).toBe(PARAM_SCHEMA.length);
  });

  it("每个参数的必填字段非空且类型合法", () => {
    for (const definition of PARAM_SCHEMA) {
      expect(definition.key.length).toBeGreaterThan(0);
      expect(PARAM_MODULES).toContain(definition.module);
      expect(definition.label.length).toBeGreaterThan(0);
      expect(["number", "boolean", "enum", "array17", "string"]).toContain(definition.type);
      expect(definition.default).toBeDefined();
      expect(definition.unit.length).toBeGreaterThan(0);
      expect([1, 2, 3]).toContain(definition.tier);
      expect(definition.hint.length).toBeGreaterThan(0);
      expect(definition.impact.length).toBeGreaterThan(0);
      if (definition.min !== undefined && definition.max !== undefined) {
        expect(definition.min).toBeLessThan(definition.max);
      }
      if (definition.step !== undefined) {
        expect(definition.step).toBeGreaterThan(0);
      }
    }
  });

  it("默认值全部通过 validateValue", () => {
    for (const definition of PARAM_SCHEMA) {
      const result = validateValue(definition, definition.default);
      expect(result.ok).toBe(true);
    }
  });

  it("array17 默认值长度均为 17 且元素为有限数字", () => {
    const arrays = PARAM_SCHEMA.filter((definition) => definition.type === "array17");
    expect(arrays.length).toBeGreaterThan(0);
    for (const definition of arrays) {
      const value = definition.default as number[];
      expect(value).toHaveLength(17);
      for (const element of value) {
        expect(Number.isFinite(element)).toBe(true);
      }
    }
  });

  it("枚举默认值必须在 options 中", () => {
    for (const definition of PARAM_SCHEMA.filter((item) => item.type === "enum")) {
      expect(definition.options).toBeDefined();
      expect(definition.options ?? []).toContain(definition.default as string);
    }
  });

  it("模块数量与必备键完整", () => {
    for (const moduleName of PARAM_MODULES) {
      const definitions = PARAM_SCHEMA.filter((definition) => definition.module === moduleName);
      expect(definitions.length).toBeGreaterThanOrEqual(MODULE_MINIMUMS[moduleName]);
      const keys = definitions.map((definition) => definition.key);
      for (const required of REQUIRED_KEYS[moduleName]) {
        expect(keys).toContain(required);
      }
    }
  });

  it("补充参数全部存在", () => {
    const keys = new Set(PARAM_KEYS);
    for (const key of ["filter.deEssHz", "filter.deEssAmountDb", "filter.deEssQ", "peak.clipMix", "global.uiTheme"]) {
      expect(keys.has(key)).toBe(true);
    }
  });

  it("Schema 摘要包含全部参数与范围信息", () => {
    const summary = buildSchemaSummary();
    expect(summary.schemaVersion).toBe(2);
    expect(summary.params).toHaveLength(PARAM_SCHEMA.length);
    for (const entry of summary.params) {
      expect(entry.key.length).toBeGreaterThan(0);
      expect(entry.unit.length).toBeGreaterThan(0);
      expect(entry.default).toBeDefined();
    }
  });
});
