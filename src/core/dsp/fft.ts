/**
 * radix-2 Cooley-Tukey FFT 与窗函数。
 *
 * 约束：长度必须为 2 的幂；实数输入零填充到指定长度后使用。
 */
import { AudioLensError } from "../errors";

/** 复数频谱（实部与虚部长度一致）。 */
export interface ComplexSpectrum {
  /** 实部。 */
  readonly real: Float64Array;
  /** 虚部。 */
  readonly imag: Float64Array;
}

/**
 * 返回不小于 n 的最小 2 的幂。
 *
 * @param n 输入长度
 * @returns 2 的幂
 * @throws AudioLensError 输入非法
 */
export function nextPowerOfTwo(n: number): number {
  if (!Number.isFinite(n) || n <= 0) {
    throw new AudioLensError("DSP_INVALID_LENGTH", "nextPowerOfTwo 需要正整数");
  }
  let power = 1;
  while (power < n) {
    power *= 2;
  }
  return power;
}

/**
 * 断言长度为 2 的幂且至少为 2。
 *
 * @param n 长度
 * @throws AudioLensError 长度非法
 */
function assertPowerOfTwo(n: number): void {
  if (!Number.isInteger(n) || n < 2 || (n & (n - 1)) !== 0) {
    throw new AudioLensError("DSP_INVALID_LENGTH", `FFT 长度必须为 2 的幂，实际 ${n}`);
  }
}

// 计划只保存常量，不在任务间共享声道数据。沿用原递推顺序以保持舍入一致。
interface TransformPlan {
  readonly swaps: Uint32Array;
  readonly rotations: Float64Array;
}

const plans = new Map<number, TransformPlan>();

function transformPlan(n: number, inverse: boolean): TransformPlan {
  const key = inverse ? -n : n;
  const cached = plans.get(key);
  if (cached) return cached;
  const swaps = new Uint32Array(n);
  let count = 0;
  let j = 0;
  for (let i = 1; i < n; i += 1) {
    let bit = n >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      swaps[count++] = i;
      swaps[count++] = j;
    }
  }
  const rotations = new Float64Array(2 * n);
  for (let length = 2; length <= n; length *= 2) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / length;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    let re = 1;
    let im = 0;
    for (let k = length; k < 2 * length; k += 2) {
      rotations[k] = re;
      rotations[k + 1] = im;
      const next = re * cos - im * sin;
      im = re * sin + im * cos;
      re = next;
    }
  }
  const plan = { swaps: swaps.subarray(0, count), rotations };
  if (n <= 16384) plans.set(key, plan);
  return plan;
}

function fftInPlace(real: Float64Array, imag: Float64Array, inverse: boolean): void {
  const n = real.length;
  const { swaps, rotations } = transformPlan(n, inverse);
  for (let p = 0; p < swaps.length; p += 2) {
    const i = swaps[p]!;
    const j = swaps[p + 1]!;
    const tr = real[i]!;
    real[i] = real[j]!;
    real[j] = tr;
    const ti = imag[i]!;
    imag[i] = imag[j]!;
    imag[j] = ti;
  }
  for (let length = 2; length <= n; length *= 2) {
    const half = length >> 1;
    for (let start = 0; start < n; start += length) {
      for (let k = 0; k < half; k += 1) {
        const wReal = rotations[length + 2 * k]!;
        const wImag = rotations[length + 2 * k + 1]!;
        const evenIndex = start + k;
        const oddIndex = evenIndex + half;
        const oddReal = real[oddIndex]!;
        const oddImag = imag[oddIndex]!;
        const vReal = oddReal * wReal - oddImag * wImag;
        const vImag = oddReal * wImag + oddImag * wReal;
        const uReal = real[evenIndex]!;
        const uImag = imag[evenIndex]!;
        real[evenIndex] = uReal + vReal;
        imag[evenIndex] = uImag + vImag;
        real[oddIndex] = uReal - vReal;
        imag[oddIndex] = uImag - vImag;
      }
    }
  }

  if (inverse) {
    const scale = 1 / n;
    for (let i = 0; i < n; i += 1) {
      real[i] = (real[i] ?? 0) * scale;
      imag[i] = (imag[i] ?? 0) * scale;
    }
  }
}

/**
 * 实数输入 FFT，返回完整复数频谱。
 *
 * @param input 实数信号，长度必须为 2 的幂
 * @returns 复数频谱
 * @throws AudioLensError 长度非法
 */
export function fftReal(input: ArrayLike<number>): ComplexSpectrum {
  const n = input.length;
  assertPowerOfTwo(n);
  const real = new Float64Array(n);
  const imag = new Float64Array(n);
  fftRealInto(input, real, imag);
  return { real, imag };
}

/**
 * 实数输入 FFT，写入调用方提供的缓冲区（长度必须一致且为 2 的幂）。
 *
 * @param input 实数信号
 * @param real 实部输出缓冲
 * @param imag 虚部输出缓冲
 * @throws AudioLensError 长度非法
 */
export function fftRealInto(input: ArrayLike<number>, real: Float64Array, imag: Float64Array): void {
  const n = input.length;
  assertPowerOfTwo(n);
  if (real.length !== n || imag.length !== n) {
    throw new AudioLensError("DSP_INVALID_LENGTH", "FFT 输出缓冲长度不一致");
  }
  if (input !== real) {
    for (let i = 0; i < n; i += 1) real[i] = input[i] ?? 0;
  }
  imag.fill(0);
  fftInPlace(real, imag, false);
}

/** 逆变换会覆盖两个缓冲，仅供独占帧使用。 */
export function ifftInPlace(real: Float64Array, imag: Float64Array): void {
  assertPowerOfTwo(real.length);
  if (imag.length !== real.length) {
    throw new AudioLensError("DSP_INVALID_LENGTH", "逆 FFT 实部与虚部长度不一致");
  }
  fftInPlace(real, imag, true);
}

/** 对独占的加窗帧应用实数对称增益，正逆变换共用同一组缓冲。 */
export function filterFrame(real: Float64Array, imag: Float64Array, gains: Float64Array): void {
  fftRealInto(real, real, imag);
  for (let k = 0; k < real.length; k += 1) {
    const gain = gains[k < gains.length ? k : real.length - k] ?? 1;
    real[k] = real[k]! * gain;
    imag[k] = imag[k]! * gain;
  }
  ifftInPlace(real, imag);
}

/**
 * 复数逆 FFT，返回实部。
 *
 * @param spectrum 复数频谱
 * @returns 时域实数信号
 * @throws AudioLensError 长度非法或实虚部长度不一致
 */
export function ifftComplex(spectrum: ComplexSpectrum): Float64Array {
  const n = spectrum.real.length;
  assertPowerOfTwo(n);
  if (spectrum.imag.length !== n) {
    throw new AudioLensError("DSP_INVALID_LENGTH", "逆 FFT 实部与虚部长度不一致");
  }
  const real = new Float64Array(n);
  const imag = new Float64Array(n);
  real.set(spectrum.real);
  imag.set(spectrum.imag);
  fftInPlace(real, imag, true);
  return real;
}

/**
 * 计算幅度谱。
 *
 * @param spectrum 复数频谱
 * @returns 每个频点的幅度
 */
export function magnitudeSpectrum(spectrum: ComplexSpectrum): Float64Array {
  const n = spectrum.real.length;
  const output = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const re = spectrum.real[i] ?? 0;
    const im = spectrum.imag[i] ?? 0;
    output[i] = Math.hypot(re, im);
  }
  return output;
}

/**
 * 周期 Hann 窗。
 *
 * @param n 窗长
 * @returns 窗系数
 * @throws AudioLensError 长度非法
 */
export function hann(n: number): Float64Array {
  if (!Number.isInteger(n) || n < 2) {
    throw new AudioLensError("DSP_INVALID_LENGTH", `窗长非法：${n}`);
  }
  const window = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n));
  }
  return window;
}

/**
 * 周期 sqrt-Hann 窗（分析窗与合成窗）。
 *
 * @param n 窗长
 * @returns 窗系数
 * @throws AudioLensError 长度非法
 */
export function sqrtHann(n: number): Float64Array {
  const window = hann(n);
  for (let i = 0; i < n; i += 1) {
    window[i] = Math.sqrt(window[i] ?? 0);
  }
  return window;
}
