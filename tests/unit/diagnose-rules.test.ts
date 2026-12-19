import { describe, expect, it } from "vitest";
import { RULES } from "../../src/core/diagnose/rules";
import type { MeasurementResult } from "../../src/core/measure/types";

/** 构造基础测量结果。 */
function base(overrides: Partial<MeasurementResult> = {}): MeasurementResult {
  const bands = Array.from({ length: 17 }, (_, index) => ({
    index,
    lowHz: 20 + index * 10,
    highHz: 30 + index * 10,
    energyDb: 0,
    deviationDb: 0,
  }));
  return {
    schemaVersion: 1,
    sampleRate: 48000,
    channels: 2,
    samplesPerChannel: 48000,
    peakDb: -6,
    rmsDb: -20,
    crestDb: 14,
    lufs: -16,
    lra: 10,
    truePeakDbtp: -1,
    clipping: { count: 0, longestRun: 0, ratio: 0 },
    dcOffset: { left: 0, right: 0, maxAbs: 0 },
    correlation: 0.9,
    sideMidDb: -6,
    silenceRatio: 0,
    bands,
    mudDb: 0,
    harshDb: 0,
    lowNullDb: 0,
    hfCutoffHz: 20000,
    resonances: [],
    performance: { onsetCount: 10, intervalCv: 0.2, sectionEnergyRangeDb: 1, regularityFlag: false },
    repair: {
      noiseFloorDb: -80,
      snrDb: 60,
      hum50Db: 0,
      hum60Db: 0,
      clicks: { count: 0, positions: [] },
      dropouts: { count: 0, positions: [] },
      reverbRatio: 0,
      sibilanceRatio: 0,
      plosiveCount: 0,
    },
    stereoBand: {
      low: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
      mid: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
      high: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
      monoLossDb: 0,
    },
    ...overrides,
  };
}

describe("诊断规则边界", () => {
  it("ARTIFACT_DC：严格大于 0.001 才触发", () => {
    expect(RULES.ARTIFACT_DC(base({ dcOffset: { left: 0.0009, right: 0, maxAbs: 0.0009 } }))).toBeNull();
    expect(RULES.ARTIFACT_DC(base({ dcOffset: { left: 0.001, right: 0, maxAbs: 0.001 } }))).toBeNull();
    expect(RULES.ARTIFACT_DC(base({ dcOffset: { left: 0.0011, right: 0, maxAbs: 0.0011 } }))).not.toBeNull();
    expect(RULES.ARTIFACT_DC(base({ dcOffset: { left: 0, right: 0, maxAbs: 0 } }))).toBeNull();
    expect(RULES.ARTIFACT_DC(base({ dcOffset: { left: 1, right: -1, maxAbs: 1 } }))).not.toBeNull();
  });

  it("TONE_MUD：>6 触发，>12 为 critical", () => {
    expect(RULES.TONE_MUD(base({ mudDb: 5.9 }))).toBeNull();
    expect(RULES.TONE_MUD(base({ mudDb: 6.0 }))).toBeNull();
    expect(RULES.TONE_MUD(base({ mudDb: 6.01 }))?.severity).toBe("warning");
    expect(RULES.TONE_MUD(base({ mudDb: 12 }))?.severity).toBe("warning");
    expect(RULES.TONE_MUD(base({ mudDb: 12.01 }))?.severity).toBe("critical");
    expect(RULES.TONE_MUD(base({ mudDb: -120 }))).toBeNull();
    expect(RULES.TONE_MUD(base({ mudDb: 1000 }))?.severity).toBe("critical");
  });

  it("TONE_HARSH：>4 触发，>8 为 critical", () => {
    expect(RULES.TONE_HARSH(base({ harshDb: 3.99 }))).toBeNull();
    expect(RULES.TONE_HARSH(base({ harshDb: 4.0 }))).toBeNull();
    expect(RULES.TONE_HARSH(base({ harshDb: 4.01 }))?.severity).toBe("warning");
    expect(RULES.TONE_HARSH(base({ harshDb: 8 }))?.severity).toBe("warning");
    expect(RULES.TONE_HARSH(base({ harshDb: 8.01 }))?.severity).toBe("critical");
    expect(RULES.TONE_HARSH(base({ harshDb: -120 }))).toBeNull();
  });

  it("TONE_LOW_NULL：>5 触发", () => {
    expect(RULES.TONE_LOW_NULL(base({ lowNullDb: 4.99 }))).toBeNull();
    expect(RULES.TONE_LOW_NULL(base({ lowNullDb: 5.0 }))).toBeNull();
    expect(RULES.TONE_LOW_NULL(base({ lowNullDb: 5.01 }))).not.toBeNull();
    expect(RULES.TONE_LOW_NULL(base({ lowNullDb: 0 }))).toBeNull();
    expect(RULES.TONE_LOW_NULL(base({ lowNullDb: 120 }))).not.toBeNull();
  });

  it("ARTIFACT_CLIPPING：count>0 触发", () => {
    expect(RULES.ARTIFACT_CLIPPING(base({ clipping: { count: 0, longestRun: 0, ratio: 0 } }))).toBeNull();
    expect(RULES.ARTIFACT_CLIPPING(base({ clipping: { count: 1, longestRun: 1, ratio: 0.0001 } }))).not.toBeNull();
    expect(RULES.ARTIFACT_CLIPPING(base({ clipping: { count: 999, longestRun: 64, ratio: 1 } }))?.repairability).toBe(
      "needs_declip",
    );
  });

  it("DYNAMIC_CRUSHED：lra<6 触发；DYNAMIC_OK：6–14；DYNAMIC_WIDE：>14", () => {
    expect(RULES.DYNAMIC_CRUSHED(base({ lra: 5.99 }))).not.toBeNull();
    expect(RULES.DYNAMIC_CRUSHED(base({ lra: 6 }))).toBeNull();
    expect(RULES.DYNAMIC_CRUSHED(base({ lra: 0 }))?.repairability).toBe("irreversible");
    expect(RULES.DYNAMIC_OK(base({ lra: 6 }))).not.toBeNull();
    expect(RULES.DYNAMIC_OK(base({ lra: 10 }))).not.toBeNull();
    expect(RULES.DYNAMIC_OK(base({ lra: 14 }))).not.toBeNull();
    expect(RULES.DYNAMIC_OK(base({ lra: 5.99 }))).toBeNull();
    expect(RULES.DYNAMIC_OK(base({ lra: 14.01 }))).toBeNull();
    expect(RULES.DYNAMIC_WIDE(base({ lra: 14 }))).toBeNull();
    expect(RULES.DYNAMIC_WIDE(base({ lra: 14.01 }))).not.toBeNull();
    expect(RULES.DYNAMIC_WIDE(base({ lra: 120 }))).not.toBeNull();
  });

  it("ARTIFACT_HF_CUTOFF：<16000 触发", () => {
    expect(RULES.ARTIFACT_HF_CUTOFF(base({ hfCutoffHz: 16001 }))).toBeNull();
    expect(RULES.ARTIFACT_HF_CUTOFF(base({ hfCutoffHz: 16000 }))).toBeNull();
    expect(RULES.ARTIFACT_HF_CUTOFF(base({ hfCutoffHz: 15999 }))).not.toBeNull();
    expect(RULES.ARTIFACT_HF_CUTOFF(base({ hfCutoffHz: 0 }))).not.toBeNull();
    expect(RULES.ARTIFACT_HF_CUTOFF(base({ hfCutoffHz: 20000 }))).toBeNull();
  });

  it("PERFORMANCE_REGULAR：regularityFlag 为 true 触发", () => {
    expect(
      RULES.PERFORMANCE_REGULAR(
        base({ performance: { onsetCount: 0, intervalCv: 1, sectionEnergyRangeDb: 0, regularityFlag: false } }),
      ),
    ).toBeNull();
    expect(
      RULES.PERFORMANCE_REGULAR(
        base({ performance: { onsetCount: 8, intervalCv: 0.01, sectionEnergyRangeDb: 1, regularityFlag: true } }),
      ),
    ).not.toBeNull();
  });

  it("STEREO_PHASE：双声道 correlation<0.3 触发，单声道不触发", () => {
    expect(RULES.STEREO_PHASE(base({ correlation: 0.3 }))).toBeNull();
    expect(RULES.STEREO_PHASE(base({ correlation: 0.29 }))).not.toBeNull();
    expect(RULES.STEREO_PHASE(base({ correlation: -1 }))).not.toBeNull();
    expect(RULES.STEREO_PHASE(base({ correlation: 0.1, channels: 1 }))).toBeNull();
    expect(RULES.STEREO_PHASE(base({ correlation: 0.9 }))).toBeNull();
  });

  it("SILENCE_RATIO：>0.5 触发", () => {
    expect(RULES.SILENCE_RATIO(base({ silenceRatio: 0.5 }))).toBeNull();
    expect(RULES.SILENCE_RATIO(base({ silenceRatio: 0.51 }))).not.toBeNull();
    expect(RULES.SILENCE_RATIO(base({ silenceRatio: 0 }))).toBeNull();
    expect(RULES.SILENCE_RATIO(base({ silenceRatio: 1 }))).not.toBeNull();
  });

  it("极端值不抛出异常", () => {
    const extreme = base({
      mudDb: Number.MAX_SAFE_INTEGER,
      harshDb: Number.MIN_SAFE_INTEGER,
      lowNullDb: -120,
      lra: -1,
      hfCutoffHz: -1,
      correlation: -1,
      silenceRatio: 1,
      dcOffset: { left: -1, right: 1, maxAbs: 1 },
    });
    expect(() => {
      for (const code of Object.keys(RULES) as Array<keyof typeof RULES>) {
        RULES[code](extreme);
      }
    }).not.toThrow();
  });
});
