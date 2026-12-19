/**
 * 演奏性测量：onset、间隔变异系数、段落能量范围。
 */
import { AudioLensError } from "../errors";
import { toMono } from "../dsp/bands";
import { fftRealInto, sqrtHann } from "../dsp/fft";
import type { PerformanceMeasurement } from "./types";

const FFT_SIZE = 1024;
const HOP_SIZE = 256;
const SECTION_COUNT = 8;
const MIN_ONSET_SEPARATION_FRAMES = 4;

/**
 * 计算演奏性测量。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @returns 演奏性测量结果
 */
export function measurePerformance(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
): PerformanceMeasurement {
  if (!(sampleRate > 0)) {
    throw new AudioLensError("PARAM_INVALID", `采样率非法：${sampleRate}`);
  }
  const mono = toMono(channels);
  const window = sqrtHann(FFT_SIZE);
  const flux: number[] = [];
  let previous: Float64Array | null = null;
  let maxMagnitude = 0;
  const frame = new Float64Array(FFT_SIZE);
  const real = new Float64Array(FFT_SIZE);
  const imag = new Float64Array(FFT_SIZE);
  const bins = FFT_SIZE / 2 + 1;
  const magnitudeA = new Float64Array(bins);
  const magnitudeB = new Float64Array(bins);
  let magnitude = magnitudeA;

  for (let start = 0; start + FFT_SIZE <= mono.length; start += HOP_SIZE) {
    frame.fill(0);
    for (let i = 0; i < FFT_SIZE; i += 1) {
      const index = start + i;
      if (index < mono.length) {
        frame[i] = (mono[index] ?? 0) * (window[i] ?? 0);
      }
    }
    fftRealInto(frame, real, imag);
    for (let k = 0; k < bins; k += 1) {
      const re = real[k] ?? 0;
      const im = imag[k] ?? 0;
      const value = Math.hypot(re, im);
      magnitude[k] = value;
      if (value > maxMagnitude) {
        maxMagnitude = value;
      }
    }
    if (previous) {
      let sum = 0;
      for (let k = 0; k < bins; k += 1) {
        const difference = (magnitude[k] ?? 0) - (previous[k] ?? 0);
        if (difference > 0) {
          sum += difference * difference;
        }
      }
      flux.push(Math.sqrt(sum));
    }
    previous = magnitude;
    magnitude = magnitude === magnitudeA ? magnitudeB : magnitudeA;
  }

  const sectionRange = measureSectionRange(mono);
  return performanceFromFlux(flux, maxMagnitude, sectionRange);
}

/**
 * 由 flux 与最大幅度生成演奏性测量（流式与整段共用）。
 *
 * @param flux 每帧 flux
 * @param maxMagnitude 全帧最大幅度
 * @param sectionRange 8 段 RMS 能量范围 dB
 * @returns 演奏性测量
 */
export function performanceFromFlux(
  flux: readonly number[],
  maxMagnitude: number,
  sectionRange: number,
): PerformanceMeasurement {
  const onsets = detectOnsets(flux, maxMagnitude);
  const intervals: number[] = [];
  for (let i = 1; i < onsets.length; i += 1) {
    intervals.push(((onsets[i] ?? 0) - (onsets[i - 1] ?? 0)) * HOP_SIZE);
  }
  let intervalCv = 1;
  if (intervals.length >= 4) {
    let mean = 0;
    for (const interval of intervals) {
      mean += interval;
    }
    mean /= intervals.length;
    let variance = 0;
    for (const interval of intervals) {
      const difference = interval - mean;
      variance += difference * difference;
    }
    variance /= intervals.length;
    intervalCv = mean > 0 ? Math.sqrt(variance) / mean : 1;
  }
  const regularityFlag = intervalCv < 0.05 && sectionRange < 2.0;
  return {
    onsetCount: onsets.length,
    intervalCv,
    sectionEnergyRangeDb: sectionRange,
    regularityFlag,
  };
}

/**
 * 由 spectral flux 检测 onset（局部极大 + 最小间隔）。
 *
 * @param flux 每帧 flux
 * @param maxMagnitude 全帧最大幅度
 * @returns onset 帧索引
 */
export function detectOnsets(flux: readonly number[], maxMagnitude: number): number[] {
  if (flux.length === 0) {
    return [];
  }
  const sorted = Array.from(flux).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  let mean = 0;
  for (const value of flux) {
    mean += value;
  }
  mean /= flux.length;
  let variance = 0;
  for (const value of flux) {
    const difference = value - mean;
    variance += difference * difference;
  }
  variance /= flux.length;
  const std = Math.sqrt(variance);
  const threshold = Math.max(median + 0.5 * std, maxMagnitude * 1e-2);
  const peaks: number[] = [];
  for (let i = 0; i < flux.length; i += 1) {
    const current = flux[i] ?? 0;
    if (current <= threshold) {
      continue;
    }
    const left = i > 0 ? (flux[i - 1] ?? 0) : -1;
    const right = i < flux.length - 1 ? (flux[i + 1] ?? 0) : -1;
    if (current >= left && current > right) {
      peaks.push(i);
    }
  }
  const merged: number[] = [];
  for (const peak of peaks) {
    const last = merged[merged.length - 1];
    if (last !== undefined && peak - last < MIN_ONSET_SEPARATION_FRAMES) {
      if ((flux[peak] ?? 0) > (flux[last] ?? 0)) {
        merged[merged.length - 1] = peak;
      }
      continue;
    }
    merged.push(peak);
  }
  return merged;
}

/**
 * 8 段 RMS 能量范围。
 *
 * @param mono 单声道信号
 * @returns dB 范围
 */
function measureSectionRange(mono: Float32Array): number {
  if (mono.length === 0) {
    return 0;
  }
  const sectionLength = Math.floor(mono.length / SECTION_COUNT);
  if (sectionLength === 0) {
    return 0;
  }
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (let section = 0; section < SECTION_COUNT; section += 1) {
    const start = section * sectionLength;
    let sum = 0;
    for (let i = start; i < start + sectionLength; i += 1) {
      const value = mono[i] ?? 0;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / sectionLength);
    const db = rms > 0 ? 20 * Math.log10(rms) : -120;
    minimum = Math.min(minimum, db);
    maximum = Math.max(maximum, db);
  }
  return maximum - minimum;
}
