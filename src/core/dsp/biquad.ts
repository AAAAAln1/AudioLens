/**
 * Biquad 滤波器（Direct Form II Transposed）。
 *
 * 系数按 RBJ Audio EQ Cookbook 生成，并按 a0 归一化。
 */
import { AudioLensError } from "../errors";

/** 归一化后的 Biquad 系数（a0 = 1）。 */
export interface BiquadCoefficients {
  /** b0。 */
  readonly b0: number;
  /** b1。 */
  readonly b1: number;
  /** b2。 */
  readonly b2: number;
  /** a1。 */
  readonly a1: number;
  /** a2。 */
  readonly a2: number;
}

/**
 * 断言滤波器稳定：|a2| < 1 且 |a1| < 1 + a2。
 *
 * @param coefficients 归一化系数
 * @throws AudioLensError 系数不稳定
 */
export function assertStable(coefficients: BiquadCoefficients): void {
  const { a1, a2 } = coefficients;
  if (!(Math.abs(a2) < 1) || !(Math.abs(a1) < 1 + a2)) {
    throw new AudioLensError("DSP_UNSTABLE_FILTER", "Biquad 系数不稳定", { a1, a2 });
  }
  for (const value of [coefficients.b0, coefficients.b1, coefficients.b2, a1, a2]) {
    if (!Number.isFinite(value)) {
      throw new AudioLensError("DSP_UNSTABLE_FILTER", "Biquad 系数非有限值");
    }
  }
}

/**
 * 归一化并校验系数。
 *
 * @param b0 b0
 * @param b1 b1
 * @param b2 b2
 * @param a0 a0
 * @param a1 a1
 * @param a2 a2
 * @returns 归一化系数
 */
function normalize(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): BiquadCoefficients {
  if (!Number.isFinite(a0) || a0 === 0) {
    throw new AudioLensError("DSP_UNSTABLE_FILTER", "Biquad a0 非法");
  }
  const coefficients: BiquadCoefficients = {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
  assertStable(coefficients);
  return coefficients;
}

/**
 * 计算中间量。
 *
 * @param sampleRate 采样率
 * @param frequency 频率
 * @param q Q 值
 * @returns omega、alpha、cos、sin
 */
function intermediate(
  sampleRate: number,
  frequency: number,
  q: number,
): {
  omega: number;
  alpha: number;
  cosOmega: number;
  sinOmega: number;
} {
  if (!(sampleRate > 0) || !(frequency > 0) || !(frequency < sampleRate / 2) || !(q > 0)) {
    throw new AudioLensError("DSP_UNSTABLE_FILTER", `滤波器参数非法：fs=${sampleRate} f=${frequency} q=${q}`);
  }
  const omega = (2 * Math.PI * frequency) / sampleRate;
  const alpha = Math.sin(omega) / (2 * q);
  return { omega, alpha, cosOmega: Math.cos(omega), sinOmega: Math.sin(omega) };
}

/**
 * 峰值滤波器。
 *
 * @param sampleRate 采样率
 * @param frequency 中心频率
 * @param q Q 值
 * @param gainDb 增益（dB）
 * @returns 归一化系数
 */
export function peaking(sampleRate: number, frequency: number, q: number, gainDb: number): BiquadCoefficients {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  const a = Math.pow(10, gainDb / 40);
  return normalize(1 + alpha * a, -2 * cosOmega, 1 - alpha * a, 1 + alpha / a, -2 * cosOmega, 1 - alpha / a);
}

/**
 * 峰值滤波器可变增益所需的常量项。
 *
 * 动态 EQ 需要逐采样按包络改变增益；预先算好 alpha 与 -2cos(omega)，
 * 避免每采样重复三角函数计算。
 *
 * @param sampleRate 采样率
 * @param frequency 中心频率
 * @param q Q 值
 * @returns alpha 与 -2cos(omega)
 */
export function peakingTerms(
  sampleRate: number,
  frequency: number,
  q: number,
): { readonly alpha: number; readonly negTwoCos: number } {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  return { alpha, negTwoCos: -2 * cosOmega };
}

/**
 * 二阶带通滤波器（0 dB 峰值增益，RBJ）。
 *
 * @param sampleRate 采样率
 * @param frequency 中心频率
 * @param q Q 值
 * @returns 归一化系数
 */
export function bandPass(sampleRate: number, frequency: number, q: number): BiquadCoefficients {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  return normalize(alpha, 0, -alpha, 1 + alpha, -2 * cosOmega, 1 - alpha);
}

/**
 * 低频架式滤波器。
 *
 * @param sampleRate 采样率
 * @param frequency 转折频率
 * @param q Q 值
 * @param gainDb 增益（dB）
 * @returns 归一化系数
 */
export function lowShelf(sampleRate: number, frequency: number, q: number, gainDb: number): BiquadCoefficients {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  const a = Math.pow(10, gainDb / 40);
  const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
  return normalize(
    a * (a + 1 - (a - 1) * cosOmega + twoSqrtAAlpha),
    2 * a * (a - 1 - (a + 1) * cosOmega),
    a * (a + 1 - (a - 1) * cosOmega - twoSqrtAAlpha),
    a + 1 + (a - 1) * cosOmega + twoSqrtAAlpha,
    -2 * (a - 1 + (a + 1) * cosOmega),
    a + 1 + (a - 1) * cosOmega - twoSqrtAAlpha,
  );
}

/**
 * 高频架式滤波器。
 *
 * @param sampleRate 采样率
 * @param frequency 转折频率
 * @param q Q 值
 * @param gainDb 增益（dB）
 * @returns 归一化系数
 */
export function highShelf(sampleRate: number, frequency: number, q: number, gainDb: number): BiquadCoefficients {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  const a = Math.pow(10, gainDb / 40);
  const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
  return normalize(
    a * (a + 1 + (a - 1) * cosOmega + twoSqrtAAlpha),
    -2 * a * (a - 1 + (a + 1) * cosOmega),
    a * (a + 1 + (a - 1) * cosOmega - twoSqrtAAlpha),
    a + 1 - (a - 1) * cosOmega + twoSqrtAAlpha,
    2 * (a - 1 - (a + 1) * cosOmega),
    a + 1 - (a - 1) * cosOmega - twoSqrtAAlpha,
  );
}

/**
 * 二阶高通滤波器。
 *
 * @param sampleRate 采样率
 * @param frequency 截止频率
 * @param q Q 值
 * @returns 归一化系数
 */
export function highPass(sampleRate: number, frequency: number, q: number): BiquadCoefficients {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  return normalize((1 + cosOmega) / 2, -(1 + cosOmega), (1 + cosOmega) / 2, 1 + alpha, -2 * cosOmega, 1 - alpha);
}

/**
 * 二阶低通滤波器。
 *
 * @param sampleRate 采样率
 * @param frequency 截止频率
 * @param q Q 值
 * @returns 归一化系数
 */
export function lowPass(sampleRate: number, frequency: number, q: number): BiquadCoefficients {
  const { alpha, cosOmega } = intermediate(sampleRate, frequency, q);
  return normalize((1 - cosOmega) / 2, 1 - cosOmega, (1 - cosOmega) / 2, 1 + alpha, -2 * cosOmega, 1 - alpha);
}

/**
 * 单级 Biquad 处理。
 *
 * @param samples 输入信号（不修改）
 * @param coefficients 归一化系数
 * @returns 新数组
 */
export function processBiquad(samples: Float32Array | Float64Array, coefficients: BiquadCoefficients): Float32Array {
  assertStable(coefficients);
  const { b0, b1, b2, a1, a2 } = coefficients;
  const output = new Float32Array(samples.length);
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const x = samples[i] ?? 0;
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    output[i] = y;
  }
  return output;
}

/**
 * 多级 Biquad 级联。
 *
 * 多级时逐采样串联并只分配一个输出数组；中间值按 Float32 舍入，
 * 与逐级整段处理逐位一致，但少一次全量分配与内存往返。
 *
 * @param samples 输入信号
 * @param coefficientsList 系数列表
 * @returns 新数组
 */
export function cascade(
  samples: Float32Array | Float64Array,
  coefficientsList: readonly BiquadCoefficients[],
): Float32Array {
  const first = coefficientsList[0];
  if (!first) {
    return samples instanceof Float32Array ? samples : Float32Array.from(samples);
  }
  if (coefficientsList.length === 1) {
    return processBiquad(samples, first);
  }
  for (const coefficients of coefficientsList) {
    assertStable(coefficients);
  }
  const output = new Float32Array(samples.length);
  const state1 = new Float64Array(coefficientsList.length);
  const state2 = new Float64Array(coefficientsList.length);
  for (let i = 0; i < samples.length; i += 1) {
    let value = samples[i] ?? 0;
    for (let index = 0; index < coefficientsList.length; index += 1) {
      const coefficients = coefficientsList[index] as BiquadCoefficients;
      const y = coefficients.b0 * value + (state1[index] ?? 0);
      state1[index] = coefficients.b1 * value - coefficients.a1 * y + (state2[index] ?? 0);
      state2[index] = coefficients.b2 * value - coefficients.a2 * y;
      value = Math.fround(y);
    }
    output[i] = value;
  }
  return output;
}
