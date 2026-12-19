import { describe, expect, it } from "vitest";
import { diagnose } from "../../src/core/diagnose/index";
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

describe("诊断报告", () => {
  it("findings 按 suggestedOrder 升序", () => {
    const report = diagnose(
      base({
        dcOffset: { left: 0.01, right: 0, maxAbs: 0.01 },
        mudDb: 8,
        harshDb: 6,
        lowNullDb: 7,
        clipping: { count: 10, longestRun: 3, ratio: 0.001 },
        lra: 15,
        hfCutoffHz: 12000,
        performance: { onsetCount: 20, intervalCv: 0.01, sectionEnergyRangeDb: 1, regularityFlag: true },
        correlation: 0.1,
        silenceRatio: 0.6,
      }),
    );
    for (let i = 1; i < report.findings.length; i += 1) {
      expect((report.findings[i]?.suggestedOrder ?? 0) >= (report.findings[i - 1]?.suggestedOrder ?? 0)).toBe(true);
    }
  });

  it("recommendedOrder 与规定顺序完全一致", () => {
    const report = diagnose(
      base({
        dcOffset: { left: 0.01, right: 0, maxAbs: 0.01 },
        mudDb: 8,
        harshDb: 6,
        lowNullDb: 7,
        clipping: { count: 10, longestRun: 3, ratio: 0.001 },
        lra: 15,
        hfCutoffHz: 12000,
        performance: { onsetCount: 20, intervalCv: 0.01, sectionEnergyRangeDb: 1, regularityFlag: true },
        correlation: 0.1,
        silenceRatio: 0.6,
      }),
    );
    expect(report.recommendedOrder).toEqual([
      "ARTIFACT_DC",
      "TONE_MUD",
      "TONE_HARSH",
      "TONE_LOW_NULL",
      "ARTIFACT_CLIPPING",
      "DYNAMIC_WIDE",
      "ARTIFACT_HF_CUTOFF",
    ]);
    expect(report.repairableCount).toBe(6);
    expect(report.irreversibleCount).toBe(0);
    expect(report.unrepairableCount).toBe(4);
    expect(report.summaryCode).toBe("UNREPAIRABLE_PRESENT");
  });

  it("HEALTHY：仅 DYNAMIC_OK", () => {
    const report = diagnose(base());
    expect(report.findings.map((finding) => finding.code)).toEqual(["DYNAMIC_OK"]);
    expect(report.repairableCount).toBe(0);
    expect(report.irreversibleCount).toBe(0);
    expect(report.unrepairableCount).toBe(0);
    expect(report.recommendedOrder).toEqual([]);
    expect(report.summaryCode).toBe("HEALTHY");
  });

  it("REPAIRABLE：存在可修项", () => {
    const report = diagnose(base({ mudDb: 8 }));
    expect(report.summaryCode).toBe("REPAIRABLE");
    expect(report.repairableCount).toBe(1);
    expect(report.recommendedOrder).toEqual(["TONE_MUD"]);
  });

  it("IRREVERSIBLE_PRESENT：不可逆优先于可修", () => {
    const report = diagnose(base({ mudDb: 8, lra: 5 }));
    expect(report.summaryCode).toBe("IRREVERSIBLE_PRESENT");
    expect(report.irreversibleCount).toBe(1);
    expect(report.recommendedOrder).toEqual(["TONE_MUD", "DYNAMIC_CRUSHED"]);
  });

  it("UNREPAIRABLE_PRESENT：修不了优先于不可逆", () => {
    const report = diagnose(
      base({
        mudDb: 8,
        lra: 5,
        performance: { onsetCount: 20, intervalCv: 0.01, sectionEnergyRangeDb: 1, regularityFlag: true },
      }),
    );
    expect(report.summaryCode).toBe("UNREPAIRABLE_PRESENT");
    expect(report.unrepairableCount).toBe(1);
  });

  it("报告可序列化、无 NaN、不修改输入", () => {
    const measurement = base({ mudDb: 8, lra: 15, clipping: { count: 2, longestRun: 1, ratio: 0.001 } });
    const snapshot = JSON.stringify(measurement);
    const report = diagnose(measurement);
    expect(JSON.stringify(measurement)).toBe(snapshot);
    const json = JSON.stringify(report);
    expect(json.includes("null")).toBe(false);
    expect(json.includes("NaN")).toBe(false);
    expect(JSON.parse(json)).toEqual(report);
    for (const finding of report.findings) {
      expect(Number.isFinite(finding.measuredValue)).toBe(true);
      expect(Number.isFinite(finding.threshold)).toBe(true);
      expect(finding.unit.length).toBeGreaterThan(0);
      expect(finding.metricName.length).toBeGreaterThan(0);
      expect(finding.messageKey.length).toBeGreaterThan(0);
    }
  });
});
