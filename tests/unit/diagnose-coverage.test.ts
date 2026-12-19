import { describe, expect, it } from "vitest";
import { diagnose } from "../../src/core/diagnose/index";
import { MESSAGE_KEYS, MESSAGE_TEXT } from "../../src/core/diagnose/messageKeys";
import { RULES } from "../../src/core/diagnose/rules";
import { DIAGNOSIS_CODES, type DiagnosisCode } from "../../src/core/diagnose/types";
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

const TRIGGERS: Record<DiagnosisCode, MeasurementResult> = {
  ARTIFACT_DC: base({ dcOffset: { left: 0.01, right: 0, maxAbs: 0.01 } }),
  TONE_MUD: base({ mudDb: 7 }),
  TONE_HARSH: base({ harshDb: 5 }),
  TONE_LOW_NULL: base({ lowNullDb: 6 }),
  ARTIFACT_CLIPPING: base({ clipping: { count: 1, longestRun: 1, ratio: 0.0001 } }),
  DYNAMIC_CRUSHED: base({ lra: 5 }),
  DYNAMIC_OK: base({ lra: 10 }),
  DYNAMIC_WIDE: base({ lra: 15 }),
  ARTIFACT_HF_CUTOFF: base({ hfCutoffHz: 15000 }),
  PERFORMANCE_REGULAR: base({
    performance: { onsetCount: 20, intervalCv: 0.01, sectionEnergyRangeDb: 1, regularityFlag: true },
  }),
  STEREO_PHASE: base({ correlation: 0.1 }),
  SILENCE_RATIO: base({ silenceRatio: 0.6 }),
  NOISE_FLOOR_HIGH: base({ repair: { ...base().repair, noiseFloorDb: -40 } }),
  SNR_LOW: base({ repair: { ...base().repair, noiseFloorDb: -60, snrDb: 10 } }),
  HUM_50: base({ repair: { ...base().repair, hum50Db: 20 } }),
  HUM_60: base({ repair: { ...base().repair, hum60Db: 20 } }),
  CLICK_DETECTED: base({ repair: { ...base().repair, clicks: { count: 3, positions: [100, 200, 300] } } }),
  DROPOUT_DETECTED: base({ repair: { ...base().repair, dropouts: { count: 2, positions: [10, 20] } } }),
  REVERB_HIGH: base({ repair: { ...base().repair, reverbRatio: 0.6 } }),
  SIBILANCE_HIGH: base({ repair: { ...base().repair, sibilanceRatio: 0.4 } }),
  PLOSIVE_HIGH: base({ repair: { ...base().repair, plosiveCount: 5 } }),
  PHASE_COMB: base({
    stereoBand: {
      ...base().stereoBand,
      low: { correlation: 0.1, widthDb: -20, monoLossDb: 0, phaseRisk: true },
      mid: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
    },
  }),
  STEREO_WIDTH_NARROW: base({ sideMidDb: -20 }),
  STEREO_WIDTH_WIDE: base({ sideMidDb: 10 }),
  MONO_COMPATIBILITY_LOW: base({ stereoBand: { ...base().stereoBand, monoLossDb: 2 } }),
  TRANSIENT_WEAK: base({ crestDb: 4 }),
  TRANSIENT_HARSH: base({ crestDb: 20 }),
  SATURATION_NEEDED: base({ crestDb: 8 }),
  REFERENCE_MISMATCH: base({
    bands: base().bands.map((band) => ({ ...band, deviationDb: 8 })),
  }),
  SECTION_IMBALANCE: base({
    performance: { onsetCount: 10, intervalCv: 0.2, sectionEnergyRangeDb: 4, regularityFlag: false },
  }),
};

describe("诊断码覆盖", () => {
  it("30 个诊断码全部有消息键、规则函数与中文文案", () => {
    expect(DIAGNOSIS_CODES).toHaveLength(30);
    for (const code of DIAGNOSIS_CODES) {
      const keys = MESSAGE_KEYS[code];
      expect(keys.title).toBe(`diagnosis.${code}.title`);
      expect(keys.detail).toBe(`diagnosis.${code}.detail`);
      expect(keys.title.length).toBeGreaterThan(0);
      expect(keys.detail.length).toBeGreaterThan(0);
      expect(typeof RULES[code]).toBe("function");
      expect(MESSAGE_TEXT[code].title.length).toBeGreaterThan(0);
      expect(MESSAGE_TEXT[code].detail.length).toBeGreaterThan(0);
    }
  });

  it("每个诊断码至少有一个用例触发", () => {
    const triggered = new Set<DiagnosisCode>();
    for (const code of DIAGNOSIS_CODES) {
      const report = diagnose(TRIGGERS[code]);
      const codes = report.findings.map((finding) => finding.code);
      expect(codes).toContain(code);
      for (const found of codes) {
        triggered.add(found);
      }
    }
    expect(triggered.size).toBe(30);
  });

  it("每条规则的发现项字段完整且顺序号正确", () => {
    const expectedOrder: Record<DiagnosisCode, number> = {
      ARTIFACT_DC: 1,
      TONE_MUD: 2,
      TONE_HARSH: 3,
      TONE_LOW_NULL: 4,
      ARTIFACT_CLIPPING: 5,
      DYNAMIC_CRUSHED: 6,
      DYNAMIC_OK: 99,
      DYNAMIC_WIDE: 7,
      ARTIFACT_HF_CUTOFF: 8,
      PERFORMANCE_REGULAR: 9,
      STEREO_PHASE: 10,
      SILENCE_RATIO: 11,
      NOISE_FLOOR_HIGH: 12,
      SNR_LOW: 12,
      HUM_50: 13,
      HUM_60: 13,
      CLICK_DETECTED: 14,
      DROPOUT_DETECTED: 14,
      REVERB_HIGH: 15,
      SIBILANCE_HIGH: 16,
      PLOSIVE_HIGH: 17,
      PHASE_COMB: 18,
      STEREO_WIDTH_NARROW: 19,
      STEREO_WIDTH_WIDE: 19,
      MONO_COMPATIBILITY_LOW: 19,
      TRANSIENT_WEAK: 20,
      TRANSIENT_HARSH: 20,
      SATURATION_NEEDED: 20,
      REFERENCE_MISMATCH: 21,
      SECTION_IMBALANCE: 22,
    };
    for (const code of DIAGNOSIS_CODES) {
      const finding = RULES[code](TRIGGERS[code]);
      expect(finding).not.toBeNull();
      if (!finding) {
        continue;
      }
      expect(finding.code).toBe(code);
      expect(finding.suggestedOrder).toBe(expectedOrder[code]);
      expect(finding.messageKey).toBe(`diagnosis.${code}.title`);
      expect(Number.isFinite(finding.measuredValue)).toBe(true);
      expect(Number.isFinite(finding.threshold)).toBe(true);
      expect(finding.severity === "info" || finding.severity === "warning" || finding.severity === "critical").toBe(
        true,
      );
      expect(["repairable", "irreversible", "unrepairable", "needs_bwe", "needs_declip", "none"]).toContain(
        finding.repairability,
      );
    }
  });
});
