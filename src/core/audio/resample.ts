/**
 * windowed-sinc 重采样（32 阶 Kaiser 窗，beta 8.6）。
 */
import { AudioLensError } from "../errors";

const HALF_TAPS = 16;
const KAISER_BETA = 8.6;

/**
 * 零阶第一类修正贝塞尔函数。
 *
 * @param x 输入
 * @returns I0(x)
 */
function besselI0(x: number): number {
  const y = (x * x) / 4;
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 40; k += 1) {
    term *= y / (k * k);
    sum += term;
    if (term < 1e-14 * sum) {
      break;
    }
  }
  return sum;
}

/**
 * Kaiser 窗。
 *
 * @param normalized 归一化位置
 * @returns 窗值
 */
function kaiserWindow(normalized: number): number {
  const value = Math.min(1, Math.abs(normalized));
  return besselI0(KAISER_BETA * Math.sqrt(1 - value * value)) / besselI0(KAISER_BETA);
}

/**
 * sinc 函数。
 *
 * @param x 输入
 * @returns sin(pi x)/(pi x)
 */
function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) {
    return 1;
  }
  const piX = Math.PI * x;
  return Math.sin(piX) / piX;
}

/**
 * 重采样。
 *
 * @param samples 输入信号（不修改）
 * @param sourceRate 源采样率
 * @param targetRate 目标采样率
 * @returns 重采样后的新数组
 * @throws AudioLensError 采样率非法
 */
export function resample(samples: Float32Array | Float64Array, sourceRate: number, targetRate: number): Float32Array {
  if (!(sourceRate > 0) || !(targetRate > 0)) {
    throw new AudioLensError("DSP_INVALID_LENGTH", `重采样采样率非法：${sourceRate} -> ${targetRate}`);
  }
  if (sourceRate === targetRate) {
    return samples instanceof Float32Array ? samples.slice() : Float32Array.from(samples);
  }
  const outputLength = Math.round((samples.length * targetRate) / sourceRate);
  const output = new Float32Array(outputLength);
  if (outputLength === 0) {
    return output;
  }
  const ratio = sourceRate / targetRate;
  const kernelAt = resamplingKernels(sourceRate, targetRate);

  for (let m = 0; m < outputLength; m += 1) {
    const position = m * ratio;
    const base = Math.floor(position);
    const kernel = kernelAt(position - base);
    let sum = 0;
    const start = base - HALF_TAPS + 1;
    const end = Math.min(HALF_TAPS * 2, samples.length - start);
    for (let k = Math.max(0, -start); k < end; k += 1) {
      sum += samples[start + k]! * kernel[k]!;
    }
    output[m] = sum;
  }
  return output;
}

/** 分数相位量化数量。 */
const PHASE_COUNT = 1024;

type KernelLookup = (fraction: number) => Float64Array;
const KERNEL_CACHE = new Map<number, KernelLookup>();
const MAX_TABLES = 8;

/**
 * 整段和流式按精确截止频率共享只读核，按实际访问的相位惰性生成。
 */
export function resamplingKernels(sourceRate: number, targetRate: number): KernelLookup {
  const cutoff = 0.5 * Math.min(1, targetRate / sourceRate);
  const existing = KERNEL_CACHE.get(cutoff);
  if (existing) {
    return existing;
  }
  const table = new Array<Float64Array | null>(PHASE_COUNT).fill(null);
  const lookup: KernelLookup = (fraction) => {
    const phase = Math.min(PHASE_COUNT - 1, Math.floor(fraction * PHASE_COUNT));
    return (table[phase] ??= buildKernel(cutoff, (phase + 0.5) / PHASE_COUNT));
  };
  if (KERNEL_CACHE.size >= MAX_TABLES) KERNEL_CACHE.delete(KERNEL_CACHE.keys().next().value!);
  KERNEL_CACHE.set(cutoff, lookup);
  return lookup;
}

/**
 * 构建并归一化指定相位的核。
 *
 * @param cutoff 截止频率
 * @param fraction 分数相位
 * @returns 归一化核
 */
export function buildKernel(cutoff: number, fraction: number): Float64Array {
  const kernel = new Float64Array(HALF_TAPS * 2);
  let normalizer = 0;
  for (let k = -HALF_TAPS + 1; k <= HALF_TAPS; k += 1) {
    const offset = k - fraction;
    const window = kaiserWindow(offset / HALF_TAPS);
    const value = 2 * cutoff * sinc(2 * cutoff * offset) * window;
    kernel[k + HALF_TAPS - 1] = value;
    normalizer += value;
  }
  if (normalizer !== 0) {
    for (let i = 0; i < kernel.length; i += 1) {
      kernel[i] = (kernel[i] ?? 0) / normalizer;
    }
  }
  return kernel;
}
