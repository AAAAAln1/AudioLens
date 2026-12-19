/**
 * 频谱测量：17 段、Mud、Harsh、lowNull、hf_cutoff、共振。
 *
 * 单帧平均功率谱只计算一次，供全部频谱指标复用。
 */
import referenceCurve from "../../../config/reference-curve.json";
import {
  BAND_EDGES_HZ,
  averagePowerSpectrum,
  bandDeviationFromEnergy,
  bandEnergyDbFromPower,
  findHfCutoffFromMagnitude,
  findResonancesFromMagnitude,
  rangeMeanDb,
  referenceRangeMeanDb,
} from "../dsp/bands";
import type { BandMeasurement, SpectrumMeasurement } from "./types";

/** 音色测量与诊断图共同使用的频率区间，单位为 Hz。 */
export const TONE_RANGES = {
  TONE_MUD: [150, 400],
  TONE_HARSH: [2000, 5000],
  TONE_LOW_NULL: [80, 200],
} as const;

/**
 * 计算频谱相关测量。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 频谱测量结果
 */
export function measureSpectrum(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  fftSize = 4096,
): SpectrumMeasurement {
  return spectrumFromPower(averagePowerSpectrum(channels, fftSize), sampleRate, fftSize);
}

/**
 * 由平均功率谱生成频谱测量（流式与整段共用）。
 *
 * @param power 平均功率谱
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 频谱测量结果
 */
export function spectrumFromPower(power: Float64Array, sampleRate: number, fftSize = 4096): SpectrumMeasurement {
  const magnitude = new Float64Array(power.length);
  for (let k = 0; k < power.length; k += 1) {
    magnitude[k] = Math.sqrt(Math.max(power[k] ?? 0, 0));
  }
  const energyDb = bandEnergyDbFromPower(power, sampleRate, fftSize);
  const reference = Float64Array.from(referenceCurve.targetDb);
  const deviation = bandDeviationFromEnergy(energyDb, reference);

  const bands: BandMeasurement[] = [];
  for (let b = 0; b < BAND_EDGES_HZ.length - 1; b += 1) {
    bands.push({
      index: b,
      lowHz: BAND_EDGES_HZ[b] ?? 0,
      highHz: BAND_EDGES_HZ[b + 1] ?? 0,
      energyDb: energyDb[b] ?? -120,
      deviationDb: deviation[b] ?? 0,
    });
  }

  const { TONE_MUD, TONE_HARSH, TONE_LOW_NULL } = TONE_RANGES;
  const mudDb = rangeMeanDb(energyDb, ...TONE_MUD) - rangeMeanDb(energyDb, 1000, 4000);
  const harshDb = rangeMeanDb(energyDb, ...TONE_HARSH) - referenceRangeMeanDb(reference, ...TONE_HARSH);
  const lowNullDb = Math.max(
    0,
    referenceRangeMeanDb(reference, ...TONE_LOW_NULL) - rangeMeanDb(energyDb, ...TONE_LOW_NULL),
  );
  const hfCutoffHz = findHfCutoffFromMagnitude(magnitude, sampleRate, fftSize);
  const resonances = findResonancesFromMagnitude(magnitude, sampleRate, fftSize);

  return { bands, mudDb, harshDb, lowNullDb, hfCutoffHz, resonances };
}
