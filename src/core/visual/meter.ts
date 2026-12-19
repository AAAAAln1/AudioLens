/**
 * 电平与响度表计算。
 *
 * 数值全部来自真实采样：峰值、RMS、LUFS-M、LUFS-S；
 * 静音等无效值映射为 -120 dB，便于 UI 显示。
 */
import { integratedLufs } from "../dsp/loudness";

/** 无效响度。 */
export const SILENCE_DB = -120;

/**
 * 线性幅度转 dB。
 *
 * @param value 线性值
 * @returns dB；0 返回 -120
 */
function toDb(value: number): number {
  return value > 0 ? 20 * Math.log10(value) : SILENCE_DB;
}

/**
 * 计算每声道峰值 dBFS。
 *
 * @param channels 声道
 * @returns 每声道峰值
 */
export function channelPeakDb(channels: readonly Float32Array[]): number[] {
  return channels.map((samples) => {
    let peak = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const abs = Math.abs(samples[i] ?? 0);
      if (abs > peak) {
        peak = abs;
      }
    }
    return toDb(peak);
  });
}

/**
 * 计算每声道 RMS dBFS。
 *
 * @param channels 声道
 * @returns 每声道 RMS
 */
export function channelRmsDb(channels: readonly Float32Array[]): number[] {
  return channels.map((samples) => {
    if (samples.length === 0) {
      return SILENCE_DB;
    }
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const value = samples[i] ?? 0;
      sum += value * value;
    }
    return toDb(Math.sqrt(sum / samples.length));
  });
}

/**
 * 截取以 endSample 结尾的窗口。
 *
 * @param channels 声道
 * @param endSample 终点采样
 * @param windowSamples 窗口长度
 * @returns 截取后的声道
 */
function sliceWindow(channels: readonly Float32Array[], endSample: number, windowSamples: number): Float32Array[] {
  const end = Math.max(0, Math.round(endSample));
  const start = Math.max(0, end - Math.max(1, Math.round(windowSamples)));
  return channels.map((samples) => samples.subarray(Math.min(start, samples.length), Math.min(end, samples.length)));
}

/**
 * 瞬时响度 LUFS-M（400ms 窗口）。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param endSample 窗口终点
 * @param windowMs 窗口毫秒
 * @returns LUFS；静音返回 -120
 */
export function momentaryLufs(
  channels: readonly Float32Array[],
  sampleRate: number,
  endSample: number,
  windowMs = 400,
): number {
  if (channels.length === 0 || sampleRate <= 0) {
    return SILENCE_DB;
  }
  const windowSamples = (sampleRate * windowMs) / 1000;
  const window = sliceWindow(channels, endSample, windowSamples);
  if ((window[0]?.length ?? 0) === 0) {
    return SILENCE_DB;
  }
  const value = integratedLufs(window, sampleRate);
  return Number.isFinite(value) ? value : SILENCE_DB;
}

/**
 * 短时响度 LUFS-S（3s 窗口）。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param endSample 窗口终点
 * @returns LUFS；静音返回 -120
 */
export function shortTermLufs(channels: readonly Float32Array[], sampleRate: number, endSample: number): number {
  return momentaryLufs(channels, sampleRate, endSample, 3000);
}

/**
 * 响度表快照。
 */
export interface MeterSnapshot {
  /** 每声道峰值 dBFS。 */
  readonly peakDb: readonly number[];
  /** 每声道 RMS dBFS。 */
  readonly rmsDb: readonly number[];
  /** 瞬时响度。 */
  readonly lufsM: number;
  /** 短时响度。 */
  readonly lufsS: number;
  /** 是否存在削波。 */
  readonly clipping: boolean;
}

/**
 * 计算响度表快照。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param endSample 播放头位置
 * @returns 快照
 */
export function computeMeterSnapshot(
  channels: readonly Float32Array[],
  sampleRate: number,
  endSample: number,
): MeterSnapshot {
  const peaks = channelPeakDb(channels);
  return {
    peakDb: peaks,
    rmsDb: channelRmsDb(channels),
    lufsM: momentaryLufs(channels, sampleRate, endSample),
    lufsS: shortTermLufs(channels, sampleRate, endSample),
    clipping: peaks.some((value) => value >= -0.01),
  };
}

/** 分片扫描块大小。 */
const LEVEL_SCAN_CHUNK = 256 * 1024;

/**
 * 让出一次事件循环。
 *
 * @returns 恢复执行的 Promise
 */
function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * 分片扫描单声道峰值与 RMS。
 *
 * @param samples 采样
 * @returns 峰值与 RMS（线性）
 */
async function scanLevels(samples: Float32Array): Promise<{ peak: number; rms: number }> {
  let peak = 0;
  let sum = 0;
  for (let offset = 0; offset < samples.length; offset += LEVEL_SCAN_CHUNK) {
    const end = Math.min(samples.length, offset + LEVEL_SCAN_CHUNK);
    for (let index = offset; index < end; index += 1) {
      const value = samples[index] ?? 0;
      const absolute = Math.abs(value);
      if (absolute > peak) {
        peak = absolute;
      }
      sum += value * value;
    }
    if (end < samples.length) {
      await yieldToMain();
    }
  }
  return { peak, rms: samples.length > 0 ? Math.sqrt(sum / samples.length) : 0 };
}

/**
 * 计算响度表快照（分片扫描，长音频不阻塞主线程）。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param endSample 播放头位置
 * @returns 快照
 */
export async function computeMeterSnapshotAsync(
  channels: readonly Float32Array[],
  sampleRate: number,
  endSample: number,
): Promise<MeterSnapshot> {
  const levels: { peak: number; rms: number }[] = [];
  if (channels.some((samples) => samples.length > LEVEL_SCAN_CHUNK)) {
    // 大素材先把扫描从调用方任务中拆出去，避免与渲染合并成长任务。
    await yieldToMain();
  }
  for (const samples of channels) {
    levels.push(await scanLevels(samples));
  }
  const peakDb = levels.map((level) => toDb(level.peak));
  return {
    peakDb,
    rmsDb: levels.map((level) => toDb(level.rms)),
    lufsM: momentaryLufs(channels, sampleRate, endSample),
    lufsS: shortTermLufs(channels, sampleRate, endSample),
    clipping: peakDb.some((value) => value >= -0.01),
  };
}
