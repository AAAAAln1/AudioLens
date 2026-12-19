/**
 * 测试用合成测量结果。
 */
import type { MeasurementResult } from "../../../src/core/measure/types";

/**
 * 构造测量结果。
 *
 * @param overrides 覆盖字段
 * @returns 测量
 */
export function measurementFixture(overrides: Partial<MeasurementResult> = {}): MeasurementResult {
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
    bands: Array.from({ length: 17 }, (_, index) => ({
      index,
      lowHz: 20 + index * 100,
      highHz: 120 + index * 100,
      energyDb: 0,
      deviationDb: 2,
    })),
    mudDb: 8,
    harshDb: 6,
    lowNullDb: 0,
    hfCutoffHz: 20000,
    resonances: [],
    performance: { onsetCount: 10, intervalCv: 0.2, sectionEnergyRangeDb: 1, regularityFlag: false },
    repair: {
      noiseFloorDb: -60,
      snrDb: 40,
      hum50Db: 0,
      hum60Db: 0,
      clicks: { count: 0, positions: [] },
      dropouts: { count: 0, positions: [] },
      reverbRatio: 0.1,
      sibilanceRatio: 0.1,
      plosiveCount: 0,
    },
    stereoBand: {
      low: { correlation: 0.9, widthDb: -6, monoLossDb: 0.1, phaseRisk: false },
      mid: { correlation: 0.9, widthDb: -6, monoLossDb: 0.1, phaseRisk: false },
      high: { correlation: 0.9, widthDb: -6, monoLossDb: 0.1, phaseRisk: false },
      monoLossDb: 0.1,
    },
    ...overrides,
  };
}
