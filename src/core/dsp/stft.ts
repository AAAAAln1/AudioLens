/**
 * 短时傅里叶变换（STFT）与逆变换（ISTFT）。
 *
 * 分析窗与合成窗均为 sqrt-Hann，hop 固定为 fftSize / 4；
 * 合成按窗平方和归一化，零填充避免边界除零。
 */
import { AudioLensError } from "../errors";
import { fftReal, ifftComplex, sqrtHann } from "./fft";

/** 单帧复数频谱。 */
export interface StftFrame {
  /** 实部。 */
  readonly real: Float64Array;
  /** 虚部。 */
  readonly imag: Float64Array;
  /** 帧序号，从 0 开始。 */
  readonly frameIndex: number;
}

/** STFT 结果。 */
export interface StftFrames {
  /** 帧列表。 */
  readonly frames: StftFrame[];
  /** FFT 长度。 */
  readonly fftSize: number;
  /** hop 长度。 */
  readonly hopSize: number;
  /** 原始采样点数。 */
  readonly sampleCount: number;
  /** 左侧零填充长度。 */
  readonly padLeft: number;
}

const SUPPORTED_FFT_SIZES: readonly number[] = [2048, 4096, 8192];

/**
 * 计算 STFT。
 *
 * @param samples 输入信号（不修改）
 * @param fftSize FFT 长度，仅允许 2048/4096/8192
 * @returns STFT 结果
 * @throws AudioLensError fftSize 非法
 */
export function stft(samples: Float32Array | Float64Array, fftSize = 4096): StftFrames {
  if (!SUPPORTED_FFT_SIZES.includes(fftSize)) {
    throw new AudioLensError("DSP_INVALID_LENGTH", `STFT fftSize 仅允许 2048/4096/8192，实际 ${fftSize}`);
  }
  const hopSize = fftSize / 4;
  const padLeft = fftSize - hopSize;
  const padRight = fftSize;
  const sampleCount = samples.length;
  const paddedLength = padLeft + sampleCount + padRight;
  const window = sqrtHann(fftSize);
  const frames: StftFrame[] = [];
  let frameIndex = 0;
  for (let start = 0; start < paddedLength; start += hopSize) {
    const frame = new Float64Array(fftSize);
    for (let i = 0; i < fftSize; i += 1) {
      const paddedIndex = start + i;
      if (paddedIndex < padLeft) {
        continue;
      }
      const sourceIndex = paddedIndex - padLeft;
      if (sourceIndex >= sampleCount) {
        continue;
      }
      frame[i] = (samples[sourceIndex] ?? 0) * (window[i] ?? 0);
    }
    const spectrum = fftReal(frame);
    frames.push({ real: spectrum.real, imag: spectrum.imag, frameIndex });
    frameIndex += 1;
  }
  return { frames, fftSize, hopSize, sampleCount, padLeft };
}

/**
 * 逆 STFT。
 *
 * @param data STFT 结果
 * @returns 时域信号（长度等于原始采样点数）
 */
export function istft(data: StftFrames): Float32Array {
  const { frames, fftSize, hopSize, sampleCount, padLeft } = data;
  if (frames.length === 0) {
    return new Float32Array(sampleCount);
  }
  const window = sqrtHann(fftSize);
  const totalLength = (frames.length - 1) * hopSize + fftSize;
  const accumulator = new Float64Array(totalLength);
  const windowSum = new Float64Array(totalLength);

  for (const frame of frames) {
    const time = ifftComplex({ real: frame.real, imag: frame.imag });
    const offset = frame.frameIndex * hopSize;
    for (let i = 0; i < fftSize; i += 1) {
      const index = offset + i;
      if (index >= totalLength) {
        break;
      }
      const windowValue = window[i] ?? 0;
      accumulator[index] = (accumulator[index] ?? 0) + (time[i] ?? 0) * windowValue;
      windowSum[index] = (windowSum[index] ?? 0) + windowValue * windowValue;
    }
  }

  const output = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const index = padLeft + i;
    const sum = windowSum[index] ?? 0;
    if (sum > 1e-8) {
      output[i] = (accumulator[index] ?? 0) / sum;
    } else {
      output[i] = 0;
    }
  }
  return output;
}

/**
 * 计算每帧频谱的功率（|X|^2）。
 *
 * @param frame 单帧
 * @returns 功率谱
 */
export function framePower(frame: StftFrame): Float64Array {
  const power = new Float64Array(frame.real.length);
  for (let i = 0; i < frame.real.length; i += 1) {
    const re = frame.real[i] ?? 0;
    const im = frame.imag[i] ?? 0;
    power[i] = re * re + im * im;
  }
  return power;
}
