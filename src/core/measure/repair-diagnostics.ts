/**
 * 修复诊断测量（Phase 13）：噪声底、SNR、50/60Hz 哼声、爆音、掉音、混响、齿音、爆破音。
 *
 * 全部指标使用确定性算法，结果为有限数值。
 */
import { averagePowerSpectrum } from "../dsp/bands";
import { fftRealInto, sqrtHann } from "../dsp/fft";
import type { EventMeasurement, RepairDiagnostics } from "./types";

const FRAME = 1024;
const HOP = 512;
const MAX_POSITIONS = 64;

/**
 * 线性幅度转 dBFS，非正数返回 -120。
 *
 * @param value 幅度
 * @returns dB 值
 */
function toDb(value: number): number {
  if (!(value > 0) || !Number.isFinite(value)) {
    return -120;
  }
  return Math.max(-120, 20 * Math.log10(value));
}

/**
 * 取排序后数组的分位值。
 *
 * @param values 已排序数组
 * @param ratio 0–1
 * @returns 分位值
 */
export function percentileSorted(values: readonly number[], ratio: number): number {
  if (values.length === 0) {
    return -120;
  }
  const index = Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * ratio)));
  return values[index] ?? -120;
}

/**
 * 计算单频点的正弦/余弦相关幅度。
 *
 * @param mono 单声道数据
 * @param sampleRate 采样率
 * @param frequency 频率
 * @returns 幅度
 */
function toneAmplitude(mono: Float64Array, sampleRate: number, frequency: number): number {
  const length = mono.length;
  if (length === 0 || frequency >= sampleRate / 2) {
    return 0;
  }
  const omega = (2 * Math.PI * frequency) / sampleRate;
  let sumSin = 0;
  let sumCos = 0;
  const step = Math.max(1, Math.floor(length / 200000));
  let counted = 0;
  for (let i = 0; i < length; i += step) {
    const value = mono[i] ?? 0;
    sumSin += value * Math.sin(omega * i);
    sumCos += value * Math.cos(omega * i);
    counted += 1;
  }
  if (counted === 0) {
    return 0;
  }
  return (2 * Math.sqrt(sumSin * sumSin + sumCos * sumCos)) / counted;
}

/**
 * 估计哼声突出度：谐波窄带能量占整体能量的比例（dB，0–60）。
 *
 * @param mono 单声道数据
 * @param sampleRate 采样率
 * @param baseHz 基频
 * @returns 突出度 dB（≥0）
 */
function humProminence(mono: Float64Array, sampleRate: number, baseHz: number, meanSquare: number): number {
  if (meanSquare <= 1e-12) {
    return 0;
  }
  let ratio = 0;
  for (let harmonic = 1; harmonic <= 3; harmonic += 1) {
    const amplitude = toneAmplitude(mono, sampleRate, baseHz * harmonic);
    ratio += (amplitude * amplitude) / 2 / meanSquare;
  }
  return Math.max(0, Math.min(60, 10 * Math.log10(Math.max(ratio, 1e-9)) + 30));
}

/**
 * 计算爆音位置：相邻样本差超过阈值且幅度足够大。
 *
 * @param mono 单声道数据
 * @returns 事件测量
 */
function detectClicks(mono: Float64Array): EventMeasurement {
  const positions: number[] = [];
  let last = -Infinity;
  let count = 0;
  for (let i = 1; i < mono.length; i += 1) {
    const current = mono[i] ?? 0;
    const previous = mono[i - 1] ?? 0;
    const difference = Math.abs(current - previous);
    if (difference > 0.45 && Math.abs(current) > 0.1) {
      count += 1;
      if (i - last >= 64) {
        if (positions.length < MAX_POSITIONS) {
          positions.push(i);
        }
        last = i;
      }
    }
  }
  return { count, positions };
}

/**
 * 计算掉音位置：连续 48 个采样点幅度低于 1e-5。
 *
 * @param mono 单声道数据
 * @returns 事件测量
 */
function detectDropouts(mono: Float64Array): EventMeasurement {
  const positions: number[] = [];
  let count = 0;
  let runStart = -1;
  let run = 0;
  for (let i = 0; i < mono.length; i += 1) {
    if (Math.abs(mono[i] ?? 0) < 1e-5) {
      if (run === 0) {
        runStart = i;
      }
      run += 1;
    } else {
      if (run >= 48) {
        count += 1;
        if (positions.length < MAX_POSITIONS) {
          positions.push(runStart);
        }
      }
      run = 0;
      runStart = -1;
    }
  }
  if (run >= 48) {
    count += 1;
    if (positions.length < MAX_POSITIONS) {
      positions.push(runStart);
    }
  }
  return { count, positions };
}

/**
 * 由帧 RMS 包络估计混响能量比。
 *
 * @param frameDb 帧 RMS dB
 * @returns 0–1
 */
export function estimateReverbRatio(frameDb: readonly number[]): number {
  if (frameDb.length < 8) {
    return 0;
  }
  let mean = 0;
  for (const value of frameDb) {
    mean += value;
  }
  mean /= frameDb.length;
  let variance = 0;
  for (const value of frameDb) {
    variance += (value - mean) * (value - mean);
  }
  if (variance <= 1e-9) {
    return 0;
  }
  let best = 0;
  for (let lag = 2; lag <= 8; lag += 1) {
    let numerator = 0;
    for (let i = lag; i < frameDb.length; i += 1) {
      numerator += ((frameDb[i] ?? mean) - mean) * ((frameDb[i - lag] ?? mean) - mean);
    }
    best = Math.max(best, numerator / variance);
  }
  return Math.max(0, Math.min(1, best));
}

/**
 * 由平均功率谱计算 5–9kHz 相对 1–10kHz 能量比。
 *
 * @param power 平均功率谱
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 0–1
 */
export function sibilanceRatioFromPower(power: Float64Array, sampleRate: number, fftSize: number): number {
  const binHz = sampleRate / fftSize;
  let sibilance = 0;
  let total = 0;
  for (let bin = 1; bin < power.length; bin += 1) {
    const frequency = bin * binHz;
    if (frequency < 1000 || frequency > 10000) {
      continue;
    }
    const value = power[bin] ?? 0;
    total += value;
    if (frequency >= 5000 && frequency <= 9000) {
      sibilance += value;
    }
  }
  return total > 0 ? Math.max(0, Math.min(1, sibilance / total)) : 0;
}

/**
 * 计算爆破音数量：低频能量占比过半且电平不低的帧簇。
 *
 * @param frameDb 帧 RMS dB
 * @param lowRatio 每帧 20–100Hz 能量占比
 * @returns 数量
 */
function countPlosives(frameDb: readonly number[], lowRatio: readonly number[]): number {
  return countPlosivesFromFrames(frameDb, lowRatio);
}

/**
 * 由帧 RMS 与低频占比统计爆破音（流式与整段共用）。
 *
 * @param frameDb 帧 RMS dB
 * @param lowRatio 每帧低频能量占比
 * @returns 数量
 */
export function countPlosivesFromFrames(frameDb: readonly number[], lowRatio: readonly number[]): number {
  let count = 0;
  let lastFrame = -Infinity;
  for (let i = 0; i < frameDb.length; i += 1) {
    if ((lowRatio[i] ?? 0) > 0.5 && (frameDb[i] ?? -120) > -35) {
      if (i - lastFrame >= 8) {
        count += 1;
      }
      lastFrame = i;
    }
  }
  return count;
}

/**
 * 计算修复诊断测量。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @returns 修复诊断
 */
export function measureRepairDiagnostics(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  power4096?: Float64Array,
): RepairDiagnostics {
  const length = channels[0]?.length ?? 0;
  const mono = new Float64Array(length);
  const channelCount = Math.max(1, channels.length);
  let sumSquares = 0;
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (const channel of channels) {
      sum += channel[i] ?? 0;
    }
    const value = sum / channelCount;
    mono[i] = value;
    sumSquares += value * value;
  }
  const meanSquare = sumSquares / Math.max(1, length);
  const rms = Math.sqrt(meanSquare);
  const silent = !(rms > 1e-6);

  const frameDb: number[] = [];
  const lowRatio: number[] = [];
  const fftSize = 1024;
  const binHz = sampleRate / fftSize;
  const window = sqrtHann(fftSize);
  const frameBuffer = new Float64Array(fftSize);
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  for (let start = 0; start + FRAME <= length; start += HOP) {
    let frameSquares = 0;
    for (let i = 0; i < FRAME; i += 1) {
      const value = mono[start + i] ?? 0;
      frameSquares += value * value;
      frameBuffer[i] = value * (window[i] ?? 0);
    }
    frameDb.push(toDb(Math.sqrt(frameSquares / FRAME)));
    fftRealInto(frameBuffer, real, imag);
    let low = 0;
    let total = 0;
    for (let bin = 1; bin < fftSize / 2 + 1; bin += 1) {
      const re = real[bin] ?? 0;
      const im = imag[bin] ?? 0;
      const value = re * re + im * im;
      total += value;
      const frequency = bin * binHz;
      if (frequency >= 20 && frequency <= 100) {
        low += value;
      }
    }
    lowRatio.push(total > 0 ? low / total : 0);
  }
  const sorted = [...frameDb].sort((a, b) => a - b);
  const noiseFloorDb = silent ? -120 : percentileSorted(sorted, 0.1);
  const activeDb = silent ? -120 : percentileSorted(sorted, 0.9);
  const snrDb = silent ? 0 : Math.max(0, activeDb - noiseFloorDb);

  return {
    noiseFloorDb,
    snrDb,
    hum50Db: silent ? 0 : humProminence(mono, sampleRate, 50, meanSquare),
    hum60Db: silent ? 0 : humProminence(mono, sampleRate, 60, meanSquare),
    clicks: silent ? { count: 0, positions: [] } : detectClicks(mono),
    dropouts: silent ? { count: 0, positions: [] } : detectDropouts(mono),
    reverbRatio: silent ? 0 : estimateReverbRatio(frameDb),
    sibilanceRatio: silent
      ? 0
      : sibilanceRatioFromPower(power4096 ?? averagePowerSpectrum(channels, 4096), sampleRate, 4096),
    plosiveCount: silent ? 0 : countPlosives(frameDb, lowRatio),
  };
}
