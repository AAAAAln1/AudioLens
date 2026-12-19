/**
 * True Peak：4 倍过采样 + 32 阶 Kaiser 窗 sinc 插值。
 */
import { AudioLensError } from "../errors";
import { scanTruePeakWindow } from "./truepeak-scan";

const HALF_TAPS = 16;
const KAISER_BETA = 8.6;
const PHASES = 3;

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
 * @param normalized 归一化位置，范围 [-1, 1]
 * @param beta 形状参数
 * @returns 窗值
 */
function kaiserWindow(normalized: number, beta: number): number {
  const value = Math.min(1, Math.abs(normalized));
  const arg = beta * Math.sqrt(1 - value * value);
  return besselI0(arg) / besselI0(beta);
}

/**
 * sinc 函数。
 *
 * @param x 输入
 * @returns sin(pi x)/(pi x)，x=0 时为 1
 */
function sinc(x: number): number {
  if (Math.abs(x) < 1e-12) {
    return 1;
  }
  const piX = Math.PI * x;
  return Math.sin(piX) / piX;
}

/**
 * 构建指定相位的小数延迟核（32 抽头，归一化和为 1）。
 *
 * @param fraction 相位偏移（0,1）
 * @returns 抽头系数
 */
function buildKernel(fraction: number): Float64Array {
  const kernel = new Float64Array(HALF_TAPS * 2);
  let sum = 0;
  for (let k = -HALF_TAPS + 1; k <= HALF_TAPS; k += 1) {
    const offset = k - fraction;
    const window = kaiserWindow(offset / HALF_TAPS, KAISER_BETA);
    const value = sinc(offset) * window;
    kernel[k + HALF_TAPS - 1] = value;
    sum += value;
  }
  if (sum !== 0) {
    for (let i = 0; i < kernel.length; i += 1) {
      kernel[i] = (kernel[i] ?? 0) / sum;
    }
  }
  return kernel;
}

const KERNELS: readonly Float64Array[] = Array.from({ length: PHASES }, (_, index) => buildKernel((index + 1) / 4));

/**
 * 计算 True Peak（dBTP）。
 *
 * @param channels 声道数组（单声道或双声道）
 * @param sampleRate 采样率
 * @returns dBTP；静音返回 -Infinity
 * @throws AudioLensError 采样率非法
 */
export function truePeakDbtp(channels: readonly (Float32Array | Float64Array)[], sampleRate: number): number {
  if (!(sampleRate > 0)) {
    throw new AudioLensError("DSP_INVALID_LENGTH", `采样率非法：${sampleRate}`);
  }
  const samplePeak = peakAbs(channels);
  if (samplePeak <= 0) {
    return -Infinity;
  }
  // 门限预筛：只有峰值 3dB 内的样本邻域可能产生更高的插值峰。
  const threshold = samplePeak * 10 ** (-3 / 20);
  let peak = samplePeak;
  for (const channel of channels) {
    const length = channel.length;
    const candidates = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      candidates[i] = Math.abs(channel[i] ?? 0) >= threshold ? 1 : 0;
    }
    const windowSize = HALF_TAPS * 2;
    let windowCount = 0;
    for (let i = 0; i < Math.min(windowSize, length); i += 1) {
      windowCount += candidates[i] ?? 0;
    }
    for (let n = 0; n < length; n += 1) {
      if (windowCount > 0) {
        peak = scanTruePeakWindow(channel, n - HALF_TAPS + 1, KERNELS, peak);
      }
      const removeIndex = n - HALF_TAPS + 1;
      if (removeIndex >= 0) {
        windowCount -= candidates[removeIndex] ?? 0;
      }
      const addIndex = n + HALF_TAPS + 1;
      if (addIndex < length) {
        windowCount += candidates[addIndex] ?? 0;
      }
    }
  }
  return 20 * Math.log10(peak);
}

/**
 * 计算样本绝对值峰值。
 *
 * @param channels 声道
 * @returns 峰值
 */
function peakAbs(channels: readonly (Float32Array | Float64Array)[]): number {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const value = Math.abs(channel[i] ?? 0);
      if (value > peak) {
        peak = value;
      }
    }
  }
  return peak;
}
