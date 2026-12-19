import { describe, expect, it } from "vitest";
import { computeReferenceMatch, type ReferenceMatchSettings } from "../../../src/core/process/reference-match";
import { applyAutomation, type AutomationState } from "../../../src/core/process/automation";
import type { MeasurementResult } from "../../../src/core/measure/types";
import type { SectionMeasurement } from "../../../src/core/measure/sections";

/**
 * 构造测量结果。
 *
 * @param bandsDb 17 段能量
 * @param lufs 响度
 * @returns 测量
 */
function measurement(bandsDb: number[], lufs = -16): MeasurementResult {
  return {
    schemaVersion: 1,
    sampleRate: 48000,
    channels: 2,
    samplesPerChannel: 48000,
    peakDb: -6,
    rmsDb: -20,
    crestDb: 14,
    lufs,
    lra: 10,
    truePeakDbtp: -1,
    clipping: { count: 0, longestRun: 0, ratio: 0 },
    dcOffset: { left: 0, right: 0, maxAbs: 0 },
    correlation: 0.9,
    sideMidDb: -6,
    silenceRatio: 0,
    bands: bandsDb.map((energyDb, index) => ({
      index,
      lowHz: 20 + index * 100,
      highHz: 120 + index * 100,
      energyDb,
      deviationDb: 0,
    })),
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
      low: { correlation: 0.9, widthDb: -6, monoLossDb: 0, phaseRisk: false },
      mid: { correlation: 0.9, widthDb: -6, monoLossDb: 0, phaseRisk: false },
      high: { correlation: 0.9, widthDb: -6, monoLossDb: 0, phaseRisk: false },
      monoLossDb: 0,
    },
  };
}

const SETTINGS: ReferenceMatchSettings = {
  enabled: true,
  blend: 1,
  maxBoostDb: 3,
  maxCutDb: 3,
  matchLoudness: true,
  matchWidth: false,
};

describe("参考曲匹配", () => {
  it("增益限制在 ±maxBoost/maxCut 内", () => {
    const current = measurement(new Array(17).fill(0));
    const reference = { bandsDb: new Array(17).fill(10), lufs: -14, lra: 9 };
    const result = computeReferenceMatch(current, reference, SETTINGS);
    expect(result.gains).toHaveLength(17);
    for (const gain of result.gains) {
      expect(gain).toBeLessThanOrEqual(3);
      expect(gain).toBeGreaterThanOrEqual(-3);
    }
  });

  it("响度限制在 -24–-9", () => {
    const current = measurement(new Array(17).fill(0));
    const loud = computeReferenceMatch(current, { bandsDb: new Array(17).fill(0), lufs: -5, lra: 9 }, SETTINGS);
    expect(loud.targetLufs).toBe(-9);
    const quiet = computeReferenceMatch(current, { bandsDb: new Array(17).fill(0), lufs: -40, lra: 9 }, SETTINGS);
    expect(quiet.targetLufs).toBe(-24);
  });

  it("指纹稳定且档案不兼容时告警", () => {
    const current = measurement(new Array(17).fill(0));
    const reference = { bandsDb: new Array(17).fill(2), lufs: -16, lra: 10 };
    const first = computeReferenceMatch(current, reference, SETTINGS);
    const second = computeReferenceMatch(current, reference, SETTINGS);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(first.fingerprint).toBe(second.fingerprint);
    const incompatible = computeReferenceMatch(current, { bandsDb: [0, 1], lufs: -16, lra: 10 }, SETTINGS);
    expect(incompatible.warnings).toContain("REFERENCE_PROFILE_INCOMPATIBLE");
  });
});

describe("分段自动化", () => {
  const sections: SectionMeasurement[] = [
    { index: 0, startSample: 0, endSample: 24000, label: "verse", confidence: 0.9, rmsDb: -20, centroidHz: 1000 },
    { index: 1, startSample: 24000, endSample: 48000, label: "chorus", confidence: 0.9, rmsDb: -14, centroidHz: 1500 },
  ];
  const state: AutomationState = {
    enabled: true,
    sections: [
      { sectionId: 0, gainDb: 6, eqTiltDb: 0 },
      { sectionId: 1, gainDb: 0, eqTiltDb: 2 },
    ],
  };

  it("边界阶跃 ≤ 0.5dB 并应用段落增益", () => {
    const input = new Float32Array(48000);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    const result = applyAutomation([input], sections, state, { gainDb: 0, eqTiltDb: 0, smoothingSamples: 480 });
    expect(result.appliedSections).toHaveLength(2);
    expect(result.maxBoundaryStepDb).toBeLessThanOrEqual(0.5);
    expect(result.warnings).toEqual([]);
    const output = result.samples[0] ?? new Float32Array();
    let inputEnergy = 0;
    let outputEnergy = 0;
    for (let i = 0; i < 20000; i += 1) {
      inputEnergy += (input[i] ?? 0) * (input[i] ?? 0);
      outputEnergy += (output[i] ?? 0) * (output[i] ?? 0);
    }
    expect(outputEnergy).toBeGreaterThan(inputEnergy);
  });

  it("旁路时零处理", () => {
    const input = new Float32Array(4800).fill(0.1);
    const result = applyAutomation(
      [input],
      sections,
      { enabled: false, sections: [] },
      { gainDb: 0, eqTiltDb: 0, smoothingSamples: 0 },
    );
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
    expect(result.appliedSections).toEqual([]);
  });
});
