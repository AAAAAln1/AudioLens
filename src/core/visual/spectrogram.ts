/**
 * STFT 频谱图与频谱分析计算。
 *
 * 纯计算模块：Hann 窗、dBFS 幅度、频率映射；渲染由 UI 负责。
 */
import { fftRealInto, hann } from "../dsp/fft";

/** 频谱图选项。 */
export interface SpectrogramOptions {
  /** FFT 长度，默认 2048。 */
  readonly fftSize?: 2048 | 4096;
  /** 最小 hop，默认 512。 */
  readonly hopSize?: 512 | 1024;
  /** 起点采样。 */
  readonly startSample?: number;
  /** 终点采样。 */
  readonly endSample?: number;
  /** 最大帧数，默认 16384。 */
  readonly maxFrames?: number;
  /** 显示下限 dBFS，默认 -100。 */
  readonly minDb?: number;
  /** 显示上限 dBFS，默认 0。 */
  readonly maxDb?: number;
  /** 声道索引；默认 0。 */
  readonly channel?: number;
}

/** 频谱图数据。 */
export interface SpectrogramData {
  /** 帧数据（frameCount × binCount，行优先，单位 dBFS）。 */
  readonly frames: Float32Array;
  /** 帧数。 */
  readonly frameCount: number;
  /** 每帧频点数（fftSize/2 + 1）。 */
  readonly binCount: number;
  /** FFT 长度。 */
  readonly fftSize: number;
  /** 有效 hop（≥ 选项 hop，可能按最大帧数放大）。 */
  readonly hopSize: number;
  /** 起点采样。 */
  readonly startSample: number;
  /** 终点采样。 */
  readonly endSample: number;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 显示下限。 */
  readonly minDb: number;
  /** 显示上限。 */
  readonly maxDb: number;
}

/** 默认最大帧数。 */
const DEFAULT_MAX_FRAMES = 16384;

/**
 * 多声道混合为单声道（等权平均）。
 *
 * @param channels 声道
 * @returns 单声道
 */
export function mixToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) {
    return new Float32Array(0);
  }
  const first = channels[0] ?? new Float32Array(0);
  if (channels.length === 1) {
    return first;
  }
  const length = channels.reduce((min, channel) => Math.min(min, channel.length), first.length);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (const channel of channels) {
      sum += channel[i] ?? 0;
    }
    output[i] = sum / channels.length;
  }
  return output;
}

/**
 * 频率映射到频点。
 *
 * @param hz 频率
 * @param fftSize FFT 长度
 * @param sampleRate 采样率
 * @returns 频点索引
 */
export function binForHz(hz: number, fftSize: number, sampleRate: number): number {
  if (!Number.isFinite(hz) || sampleRate <= 0 || fftSize <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(fftSize / 2, Math.round((hz / sampleRate) * fftSize)));
}

/**
 * 频点映射到频率。
 *
 * @param bin 频点
 * @param fftSize FFT 长度
 * @param sampleRate 采样率
 * @returns 频率 Hz
 */
export function hzForBin(bin: number, fftSize: number, sampleRate: number): number {
  return (Math.max(0, Math.min(fftSize / 2, bin)) / fftSize) * sampleRate;
}

/**
 * 计算单帧 dBFS 频谱。
 *
 * @param samples 单声道
 * @param centerSample 窗口中心采样
 * @param fftSize FFT 长度
 * @param window Hann 窗
 * @param real 复用实部
 * @param imag 复用虚部
 * @param output 复用输出
 * @param minDb 下限
 * @returns 输出
 */
function frameDb(
  samples: Float32Array,
  centerSample: number,
  fftSize: number,
  window: Float64Array,
  real: Float64Array,
  imag: Float64Array,
  output: Float32Array,
  minDb: number,
): Float32Array {
  const half = fftSize >> 1;
  const start = centerSample - half;
  for (let i = 0; i < fftSize; i += 1) {
    const index = start + i;
    const value = index >= 0 && index < samples.length ? (samples[index] ?? 0) : 0;
    real[i] = value * (window[i] ?? 0);
    imag[i] = 0;
  }
  fftRealInto(real, real, imag);
  const scale = 4 / fftSize;
  const bins = half + 1;
  for (let bin = 0; bin < bins; bin += 1) {
    const re = real[bin] ?? 0;
    const im = imag[bin] ?? 0;
    const magnitude = Math.hypot(re, im) * scale;
    const db = magnitude > 0 ? 20 * Math.log10(magnitude) : minDb;
    output[bin] = Math.max(minDb, db);
  }
  return output;
}

/**
 * 计算频谱图。
 *
 * @param samples 单声道采样
 * @param sampleRate 采样率
 * @param options 选项
 * @returns 频谱图数据
 */
export function computeSpectrogram(
  samples: Float32Array,
  sampleRate: number,
  options: SpectrogramOptions = {},
): SpectrogramData {
  const fftSize = options.fftSize ?? 2048;
  const minHop = options.hopSize ?? 512;
  const minDb = options.minDb ?? -100;
  const maxDb = options.maxDb ?? 0;
  const startSample = Math.max(0, Math.round(options.startSample ?? 0));
  const endSample = Math.min(samples.length, Math.round(options.endSample ?? samples.length));
  const range = Math.max(0, endSample - startSample);
  const binCount = (fftSize >> 1) + 1;
  const maxFrames = Math.max(1, Math.floor(options.maxFrames ?? DEFAULT_MAX_FRAMES));
  const hopSize = Math.max(minHop, Math.ceil(range / maxFrames / minHop) * minHop);
  const frameCount = range > 0 ? Math.max(1, Math.ceil(range / hopSize)) : 0;
  const frames = new Float32Array(frameCount * binCount);
  if (frameCount === 0) {
    return {
      frames,
      frameCount,
      binCount,
      fftSize,
      hopSize,
      startSample,
      endSample,
      sampleRate,
      minDb,
      maxDb,
    };
  }
  const window = hann(fftSize);
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const frame = new Float32Array(binCount);
  const half = fftSize >> 1;
  for (let index = 0; index < frameCount; index += 1) {
    const center = startSample + index * hopSize + (hopSize >> 1) + half;
    frameDb(samples, center, fftSize, window, real, imag, frame, minDb);
    frames.set(frame, index * binCount);
  }
  return {
    frames,
    frameCount,
    binCount,
    fftSize,
    hopSize,
    startSample,
    endSample: Math.min(endSample, startSample + frameCount * hopSize),
    sampleRate,
    minDb,
    maxDb,
  };
}

/**
 * 计算居中于指定采样点的频谱（频谱分析器）。
 *
 * @param samples 单声道
 * @param centerSample 中心采样
 * @param fftSize FFT 长度
 * @param minDb 下限
 * @returns 每个频点的 dBFS
 */
export function analyzeSpectrum(
  samples: Float32Array,
  centerSample: number,
  fftSize = 4096,
  minDb = -100,
): Float32Array {
  const size = fftSize === 4096 ? 4096 : 2048;
  const window = hann(size);
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  const output = new Float32Array((size >> 1) + 1);
  return frameDb(samples, Math.round(centerSample), size, window, real, imag, output, minDb);
}

/**
 * 读取频谱图单元格 dB。
 *
 * @param data 频谱图
 * @param frameIndex 帧
 * @param binIndex 频点
 * @returns dBFS
 */
export function cellDb(data: SpectrogramData, frameIndex: number, binIndex: number): number {
  const frame = Math.max(0, Math.min(data.frameCount - 1, Math.floor(frameIndex)));
  const bin = Math.max(0, Math.min(data.binCount - 1, Math.floor(binIndex)));
  return data.frames[frame * data.binCount + bin] ?? data.minDb;
}

/**
 * 频谱图帧对应的时间（秒）。
 *
 * @param data 频谱图
 * @param frameIndex 帧
 * @returns 秒
 */
export function frameTimeSeconds(data: SpectrogramData, frameIndex: number): number {
  const sample = data.startSample + frameIndex * data.hopSize + data.hopSize / 2;
  return data.sampleRate > 0 ? sample / data.sampleRate : 0;
}

/** 色图取值。 */
export type ColorMapName = import("./types").ColorMap;

// 按亮度递增插值，预计算 256 级色表，避免在每一帧的像素循环里重复分配数组。
const ICE_STOPS = [
  [7, 9, 26],
  [29, 24, 79],
  [64, 47, 151],
  [95, 81, 223],
  [81, 156, 251],
  [91, 231, 255],
  [230, 255, 255],
] as const;
const ICE_COLORS = Array.from({ length: 256 }, (_, index): readonly [number, number, number] => {
  const position = (index * (ICE_STOPS.length - 1)) / 255;
  const start = Math.floor(position);
  const low = ICE_STOPS[start] ?? ICE_STOPS[0];
  const high = ICE_STOPS[start + 1] ?? low;
  const mix = (n: 0 | 1 | 2) => Math.round(low[n] + (high[n] - low[n]) * (position - start));
  return [mix(0), mix(1), mix(2)];
});

/**
 * 映射 dB 到 RGB 颜色。
 *
 * @param db dBFS
 * @param minDb 下限
 * @param maxDb 上限
 * @param map 色图
 * @returns RGB（0–255）
 */
export function colorForDb(
  db: number,
  minDb: number,
  maxDb: number,
  map: ColorMapName,
): readonly [number, number, number] {
  const span = Math.max(1e-9, maxDb - minDb);
  const t = Math.max(0, Math.min(1, (db - minDb) / span));
  if (map === "ice") return ICE_COLORS[Math.round(t * 255)] ?? [7, 9, 26];
  if (map === "viridis") {
    return [Math.round(68 + t * (253 - 68)), Math.round(1 + t * (231 - 1)), Math.round(84 + t * (37 - 84))];
  }
  return [Math.round(10 + t * (252 - 10)), Math.round(8 + t * (253 - 8)), Math.round(26 + t * (191 - 26))];
}
