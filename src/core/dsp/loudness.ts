/**
 * ITU-R BS.1770-4 K 加权、积分响度（LUFS）、响度范围（LRA）。
 *
 * 采样率非 48000 时先重采样到 48000 再计算。
 * 只保存每 100ms 的累积能量，积分响度和响度范围共享重采样与 K 加权。
 */
import { resample } from "../audio/resample";
import { AudioLensError } from "../errors";
import { truePeakDbtp } from "./truepeak";

const TARGET_SAMPLE_RATE = 48000;
const BLOCK_SAMPLES = 19200;
const BLOCK_STEP = 4800;
const SHORT_TERM_SAMPLES = 144000;
const SHORT_TERM_STEP = 48000;
const ABSOLUTE_GATE = -70;
const RELATIVE_GATE = -10;

interface BiquadStage {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

/** 一级高 shelf（48kHz，BS.1770-4）。 */
const SHELF_STAGE: BiquadStage = {
  b0: 1.53512485958697,
  b1: -2.69169618940638,
  b2: 1.19839281085285,
  a1: -1.69065929318241,
  a2: 0.73248077421585,
};

/** 一级高通（48kHz，BS.1770-4）。 */
const HIGHPASS_STAGE: BiquadStage = {
  b0: 1,
  b1: -2,
  b2: 1,
  a1: -1.99004745483398,
  a2: 0.99007225036621,
};

/**
 * 构造滤波前的声道数据（必要时重采样）。
 *
 * @param channels 输入声道
 * @param sampleRate 采样率
 * @returns 48kHz 声道与统一长度
 */
function prepareChannels(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
): { channels: (Float32Array | Float64Array)[]; length: number } {
  if (channels.length === 0) {
    throw new AudioLensError("DSP_INVALID_LENGTH", "响度计算需要至少一个声道");
  }
  const prepared: (Float32Array | Float64Array)[] = [];
  for (const channel of channels) {
    if (sampleRate === TARGET_SAMPLE_RATE) {
      prepared.push(channel instanceof Float32Array ? channel : Float32Array.from(channel));
    } else {
      prepared.push(resample(channel, sampleRate, TARGET_SAMPLE_RATE));
    }
  }
  let length = prepared[0]?.length ?? 0;
  for (const channel of prepared) {
    length = Math.min(length, channel.length);
  }
  return { channels: prepared, length };
}

/**
 * 每个窗口端点均落在 100ms 网格上，末尾不足一个窗口时另取整段总和。
 *
 * @param channel 声道
 * @param length 有效长度
 * @returns 稀疏前缀和，按原顺序逐样本累加以保持舍入结果
 */
function cumulativeEnergy(channel: Float32Array | Float64Array, length: number): Float64Array {
  const data = new Float64Array(Math.ceil(length / BLOCK_STEP) + 1);
  let sum = 0;
  let boundary = BLOCK_STEP;
  let block = 1;
  let z1Shelf = 0;
  let z2Shelf = 0;
  let z1High = 0;
  let z2High = 0;
  for (let i = 0; i < length; i += 1) {
    const x = channel[i] ?? 0;
    const yShelf = SHELF_STAGE.b0 * x + z1Shelf;
    z1Shelf = SHELF_STAGE.b1 * x - SHELF_STAGE.a1 * yShelf + z2Shelf;
    z2Shelf = SHELF_STAGE.b2 * x - SHELF_STAGE.a2 * yShelf;
    const yHigh = HIGHPASS_STAGE.b0 * yShelf + z1High;
    z1High = HIGHPASS_STAGE.b1 * yShelf - HIGHPASS_STAGE.a1 * yHigh + z2High;
    z2High = HIGHPASS_STAGE.b2 * yShelf - HIGHPASS_STAGE.a2 * yHigh;
    sum += yHigh * yHigh;
    if (i + 1 === boundary) {
      data[block++] = sum;
      boundary += BLOCK_STEP;
    }
  }
  data[data.length - 1] = sum;
  return data;
}

function windowEnergies(prefixes: Float64Array[], length: number, windowSamples: number, step: number): Float64Array {
  const width = Math.min(length, windowSamples);
  const count = Math.floor((length - width) / step) + 1;
  const output = new Float64Array(count);
  for (const data of prefixes) {
    for (let index = 0; index < count; index += 1) {
      const start = (index * step) / BLOCK_STEP;
      const end = start + Math.ceil(width / BLOCK_STEP);
      output[index] = output[index]! + (data[end]! - data[start]!) / width;
    }
  }
  return output;
}

/**
 * 由均方值计算响度。
 *
 * @param z 均方值
 * @returns LUFS；z=0 时返回 -Infinity
 */
function loudnessFromMeanSquare(z: number): number {
  if (!(z > 0)) {
    return -Infinity;
  }
  return -0.691 + 10 * Math.log10(z);
}

/**
 * 计算积分响度（LUFS）。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @returns LUFS；静音返回 -Infinity
 */
export function integratedLufs(channels: readonly (Float32Array | Float64Array)[], sampleRate: number): number {
  return measureLoudness(channels, sampleRate).lufs;
}

/** 同时计算两种窗口，避免二次重采样和滤波。 */
export function measureLoudness(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
): { lufs: number; lra: number } {
  const prepared = prepareChannels(channels, sampleRate);
  if (prepared.length === 0) return { lufs: -Infinity, lra: 0 };
  const prefixes = prepared.channels.map((channel) => cumulativeEnergy(channel, prepared.length));
  return {
    lufs: integratedFromBlocks(windowEnergies(prefixes, prepared.length, BLOCK_SAMPLES, BLOCK_STEP)),
    lra: rangeFromWindows(windowEnergies(prefixes, prepared.length, SHORT_TERM_SAMPLES, SHORT_TERM_STEP)),
  };
}

function integratedFromBlocks(zByBlock: Float64Array): number {
  const blocks: Array<{ z: number; loudness: number }> = [];
  for (let index = 0; index < zByBlock.length; index += 1) {
    const z = zByBlock[index] ?? 0;
    blocks.push({ z, loudness: loudnessFromMeanSquare(z) });
  }
  const absoluteGated = blocks.filter((block) => block.loudness > ABSOLUTE_GATE);
  if (absoluteGated.length === 0) {
    return -Infinity;
  }
  let meanZ = 0;
  for (const block of absoluteGated) {
    meanZ += block.z;
  }
  meanZ /= absoluteGated.length;
  const relativeThreshold = loudnessFromMeanSquare(meanZ) + RELATIVE_GATE;
  const relativeGated = absoluteGated.filter((block) => block.loudness > relativeThreshold);
  const finalBlocks = relativeGated.length > 0 ? relativeGated : absoluteGated;
  let finalZ = 0;
  for (const block of finalBlocks) {
    finalZ += block.z;
  }
  finalZ /= finalBlocks.length;
  return loudnessFromMeanSquare(finalZ);
}

/**
 * 线性插值分位数。
 *
 * @param sorted 已排序数组
 * @param fraction 分位，0–1
 * @returns 分位值
 */
function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  if (sorted.length === 1) {
    return sorted[0] ?? 0;
  }
  const position = fraction * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted[lower] ?? 0;
  const upperValue = sorted[upper] ?? lowerValue;
  const weight = position - lower;
  return lowerValue + (upperValue - lowerValue) * weight;
}

/**
 * 计算响度范围（LRA）。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @returns LRA（LU）；不足两个窗口时返回 0
 */
export function loudnessRange(channels: readonly (Float32Array | Float64Array)[], sampleRate: number): number {
  return measureLoudness(channels, sampleRate).lra;
}

function rangeFromWindows(zByWindow: Float64Array): number {
  const values: number[] = [];
  for (let index = 0; index < zByWindow.length; index += 1) {
    values.push(loudnessFromMeanSquare(zByWindow[index] ?? 0));
  }
  const gated = values.filter((value) => value > ABSOLUTE_GATE).sort((a, b) => a - b);
  if (gated.length < 2) {
    return 0;
  }
  const low = percentile(gated, 0.1);
  const high = percentile(gated, 0.95);
  return Math.max(0, high - low);
}

export { truePeakDbtp };
