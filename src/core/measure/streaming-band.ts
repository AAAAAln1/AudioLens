/**
 * 流式立体声频段统计：和式累加（均值/协方差/方差/能量），
 * 结束时按与整段 Pearson 相同的口径生成条目。
 */
import { highPass, lowPass, type BiquadCoefficients } from "../dsp/biquad";
import type { StereoBandEntry, StereoBandMeasurement } from "./types";

/** 频段统计累加器。 */
export interface BandStats {
  count: number;
  meanLeft: number;
  meanRight: number;
  covariance: number;
  varianceLeft: number;
  varianceRight: number;
  sideEnergy: number;
  midEnergy: number;
  stereoEnergy: number;
  monoEnergy: number;
}

/**
 * 创建空统计。
 *
 * @returns 统计
 */
export function emptyBandStats(): BandStats {
  return {
    count: 0,
    meanLeft: 0,
    meanRight: 0,
    covariance: 0,
    varianceLeft: 0,
    varianceRight: 0,
    sideEnergy: 0,
    midEnergy: 0,
    stereoEnergy: 0,
    monoEnergy: 0,
  };
}

/**
 * 由和式统计生成频段条目（与整段 Pearson 口径一致）。
 *
 * @param stats 统计
 * @returns 条目
 */
export function bandEntryFromStats(stats: BandStats): StereoBandEntry {
  const length = Math.max(1, stats.count);
  const meanLeft = stats.meanLeft / length;
  const meanRight = stats.meanRight / length;
  const covariance = stats.covariance - length * meanLeft * meanRight;
  const varianceLeft = stats.varianceLeft - length * meanLeft * meanLeft;
  const varianceRight = stats.varianceRight - length * meanRight * meanRight;
  let correlation = 1;
  if (varianceLeft > 0 && varianceRight > 0) {
    correlation = covariance / Math.sqrt(varianceLeft * varianceRight);
  }
  correlation = Math.max(-1, Math.min(1, correlation));
  const sideRms = Math.sqrt(stats.sideEnergy / length);
  const midRms = Math.sqrt(stats.midEnergy / length);
  const widthDb = midRms > 0 && sideRms > 0 ? 20 * Math.log10(sideRms / midRms) : -120;
  const stereoRms = Math.sqrt(stats.stereoEnergy / length);
  const monoRms = Math.sqrt(stats.monoEnergy / length);
  const monoLossDb = stereoRms > 0 && monoRms > 0 ? Math.max(0, 20 * Math.log10(stereoRms / monoRms)) : 0;
  return {
    correlation,
    widthDb,
    monoLossDb: Number.isFinite(monoLossDb) ? monoLossDb : 0,
    phaseRisk: correlation < 0.3,
  };
}

/** 带状态的频段滤波器。 */
export interface BandFilterState {
  readonly sections: BiquadCoefficients[];
  readonly z1: Float64Array;
  readonly z2: Float64Array;
}

/**
 * 创建滤波状态。
 *
 * @param sections 系数
 * @returns 状态
 */
export function createFilterState(sections: BiquadCoefficients[]): BandFilterState {
  return { sections, z1: new Float64Array(sections.length), z2: new Float64Array(sections.length) };
}

/**
 * 流式滤波（与 cascade 的逐级 Float32 舍入一致）。
 *
 * @param input 输入
 * @param state 状态
 * @returns 输出
 */
export function filterStream(input: Float32Array, state: BandFilterState): Float32Array {
  const output = new Float32Array(input.length);
  const { sections, z1, z2 } = state;
  for (let i = 0; i < input.length; i += 1) {
    let value = input[i] ?? 0;
    for (let index = 0; index < sections.length; index += 1) {
      const coefficients = sections[index] as BiquadCoefficients;
      const y = coefficients.b0 * value + (z1[index] ?? 0);
      z1[index] = coefficients.b1 * value - coefficients.a1 * y + (z2[index] ?? 0);
      z2[index] = coefficients.b2 * value - coefficients.a2 * y;
      value = Math.fround(y);
    }
    output[i] = value;
  }
  return output;
}

/** 三频段立体声统计跟踪器（低/中/高 + 全带）。 */
export class StereoBandTracker {
  private readonly channels: number;
  private readonly lowStates: BandFilterState[];
  private readonly midLowStates: BandFilterState[];
  private readonly midHighStates: BandFilterState[];
  private readonly highStates: BandFilterState[];
  private readonly lowStats = emptyBandStats();
  private readonly midStats = emptyBandStats();
  private readonly highStats = emptyBandStats();
  private readonly overallStats = emptyBandStats();

  /**
   * @param channels 声道数
   * @param sampleRate 采样率
   */
  constructor(channels: number, sampleRate: number) {
    this.channels = channels;
    const lowSections = [lowPass(sampleRate, Math.min(200, sampleRate / 2 - 200), 0.7071)];
    lowSections.push(lowSections[0] as BiquadCoefficients);
    const splitHigh = Math.min(4000, sampleRate / 2 - 500);
    const midLow = [highPass(sampleRate, Math.min(200, sampleRate / 2 - 200), 0.7071)];
    midLow.push(midLow[0] as BiquadCoefficients);
    const midHigh = [lowPass(sampleRate, splitHigh, 0.7071)];
    midHigh.push(midHigh[0] as BiquadCoefficients);
    const high = [highPass(sampleRate, splitHigh, 0.7071)];
    high.push(high[0] as BiquadCoefficients);
    this.lowStates = Array.from({ length: channels }, () => createFilterState(lowSections));
    this.midLowStates = Array.from({ length: channels }, () => createFilterState(midLow));
    this.midHighStates = Array.from({ length: channels }, () => createFilterState(midHigh));
    this.highStates = Array.from({ length: channels }, () => createFilterState(high));
  }

  /**
   * 推入一块立体声数据。
   *
   * @param channels 声道
   */
  push(channels: readonly Float32Array[]): void {
    if (this.channels < 2) {
      return;
    }
    const left = channels[0];
    const right = channels[1];
    if (!left || !right) {
      return;
    }
    this.accumulatePair(this.overallStats, left, right);
    const leftLow = filterStream(left, this.lowStates[0] ?? createFilterState([]));
    const rightLow = filterStream(right, this.lowStates[1] ?? createFilterState([]));
    this.accumulatePair(this.lowStats, leftLow, rightLow);
    const leftMidLow = filterStream(left, this.midLowStates[0] ?? createFilterState([]));
    const rightMidLow = filterStream(right, this.midLowStates[1] ?? createFilterState([]));
    const leftMid = filterStream(leftMidLow, this.midHighStates[0] ?? createFilterState([]));
    const rightMid = filterStream(rightMidLow, this.midHighStates[1] ?? createFilterState([]));
    this.accumulatePair(this.midStats, leftMid, rightMid);
    const leftHigh = filterStream(left, this.highStates[0] ?? createFilterState([]));
    const rightHigh = filterStream(right, this.highStates[1] ?? createFilterState([]));
    this.accumulatePair(this.highStats, leftHigh, rightHigh);
  }

  /**
   * 累加一对样本的统计量。
   *
   * @param stats 统计
   * @param left 左
   * @param right 右
   */
  private accumulatePair(stats: BandStats, left: Float32Array, right: Float32Array): void {
    const length = Math.min(left.length, right.length);
    for (let i = 0; i < length; i += 1) {
      const l = left[i] ?? 0;
      const r = right[i] ?? 0;
      stats.meanLeft += l;
      stats.meanRight += r;
      stats.covariance += l * r;
      stats.varianceLeft += l * l;
      stats.varianceRight += r * r;
      const side = (l - r) / 2;
      const mid = (l + r) / 2;
      stats.sideEnergy += side * side;
      stats.midEnergy += mid * mid;
      stats.stereoEnergy += (l * l + r * r) / 2;
      stats.monoEnergy += mid * mid;
    }
    stats.count += length;
  }

  /**
   * 全带相关性与 Side/Mid。
   *
   * @returns 结果
   */
  stereo(): { readonly correlation: number; readonly sideMidDb: number } {
    if (this.channels < 2 || this.overallStats.count === 0) {
      return { correlation: 1, sideMidDb: -120 };
    }
    const entry = bandEntryFromStats(this.overallStats);
    return { correlation: entry.correlation, sideMidDb: entry.widthDb };
  }

  /**
   * 三段立体声结果。
   *
   * @returns 三段结果
   */
  stereoBand(): StereoBandMeasurement {
    if (this.channels < 2 || this.overallStats.count === 0) {
      const neutral: StereoBandEntry = { correlation: 1, widthDb: -120, monoLossDb: 0, phaseRisk: false };
      return { low: neutral, mid: neutral, high: neutral, monoLossDb: 0 };
    }
    return {
      low: bandEntryFromStats(this.lowStats),
      mid: bandEntryFromStats(this.midStats),
      high: bandEntryFromStats(this.highStats),
      monoLossDb: bandEntryFromStats(this.overallStats).monoLossDb,
    };
  }
}
