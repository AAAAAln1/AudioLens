/**
 * 降噪（Phase 13）：谱减法 / Wiener 滤波，噪声谱取自最安静分位帧。
 */
import { fftReal, hann, ifftComplex } from "../dsp/fft";
import { AudioLensError } from "../errors";

/** 设置。 */
export interface DenoiseSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 模式。 */
  readonly mode: "spectral" | "wiener";
  /** 过减系数。 */
  readonly oversubtraction: number;
  /** 残留下限 dB。 */
  readonly floorDb: number;
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
  /** 噪声帧分位（%）。 */
  readonly noisePercentile: number;
}

/** 结果。 */
export interface DenoiseResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 处理前噪声底 dBFS。 */
  readonly noiseFloorBeforeDb: number;
  /** 处理后噪声底 dBFS。 */
  readonly noiseFloorAfterDb: number;
  /** 处理前 SNR dB。 */
  readonly snrBeforeDb: number;
  /** 处理后 SNR dB。 */
  readonly snrAfterDb: number;
}

const FRAME = 2048;
const HOP = 512;

/**
 * 计算帧 RMS 分位。
 *
 * @param channels 声道
 * @param ratio 分位
 * @returns dB
 */
function framePercentileDb(channels: readonly Float32Array[], ratio: number): number {
  const values: number[] = [];
  const length = channels[0]?.length ?? 0;
  for (let start = 0; start + FRAME <= length; start += HOP) {
    let sum = 0;
    for (const channel of channels) {
      for (let i = 0; i < FRAME; i += 1) {
        const value = channel[start + i] ?? 0;
        sum += value * value;
      }
    }
    const rms = Math.sqrt(sum / (FRAME * Math.max(1, channels.length)));
    values.push(rms > 0 ? 20 * Math.log10(rms) : -120);
  }
  values.sort((a, b) => a - b);
  if (values.length === 0) {
    return -120;
  }
  return values[Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * ratio)))] ?? -120;
}

/**
 * 应用降噪。
 *
 * @param channels 输入声道（不修改）
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyDenoise(
  channels: readonly Float32Array[],
  settings: DenoiseSettings,
  signal?: AbortSignal,
): DenoiseResult {
  const noiseFloorBeforeDb = framePercentileDb(channels, 0.1);
  const activeBeforeDb = framePercentileDb(channels, 0.9);
  if (!settings.enabled || channels.length === 0) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: [],
      noiseFloorBeforeDb,
      noiseFloorAfterDb: noiseFloorBeforeDb,
      snrBeforeDb: Math.max(0, activeBeforeDb - noiseFloorBeforeDb),
      snrAfterDb: Math.max(0, activeBeforeDb - noiseFloorBeforeDb),
    };
  }
  const length = channels[0]?.length ?? 0;
  const window = hann(FRAME);
  const binCount = FRAME / 2 + 1;
  const frames: Float64Array[] = [];
  const frameRms: number[] = [];
  for (let start = 0; start + FRAME <= length; start += HOP) {
    const mix = new Float64Array(FRAME);
    for (const channel of channels) {
      for (let i = 0; i < FRAME; i += 1) {
        mix[i] = (mix[i] ?? 0) + ((channel[start + i] ?? 0) / Math.max(1, channels.length)) * (window[i] ?? 0);
      }
    }
    const spectrum = fftReal(mix);
    const power = new Float64Array(binCount);
    for (let bin = 0; bin < binCount; bin += 1) {
      const real = spectrum.real[bin] ?? 0;
      const imag = spectrum.imag[bin] ?? 0;
      power[bin] = real * real + imag * imag;
    }
    frames.push(power);
    let sum = 0;
    for (let i = 0; i < FRAME; i += 1) {
      const value = mix[i] ?? 0;
      sum += value * value;
    }
    frameRms.push(Math.sqrt(sum / FRAME));
  }
  if (frames.length === 0) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: ["DENOISE_SKIPPED_SHORT_INPUT"],
      noiseFloorBeforeDb,
      noiseFloorAfterDb: noiseFloorBeforeDb,
      snrBeforeDb: Math.max(0, activeBeforeDb - noiseFloorBeforeDb),
      snrAfterDb: Math.max(0, activeBeforeDb - noiseFloorBeforeDb),
    };
  }
  const sortedRms = [...frameRms].sort((a, b) => a - b);
  const medianRms = sortedRms[Math.floor(sortedRms.length / 2)] ?? 0;
  const percentile = Math.max(1, Math.min(30, settings.noisePercentile)) / 100;
  const noisePower = new Float64Array(binCount);
  for (let bin = 0; bin < binCount; bin += 1) {
    const values = frames.map((frame) => frame[bin] ?? 0).sort((a, b) => a - b);
    noisePower[bin] = values[Math.floor((values.length - 1) * percentile)] ?? 0;
  }
  const maxReduction = Math.max(0, Math.min(18, settings.maxReductionDb));
  const floor = Math.max(-24, Math.min(0, settings.floorDb));
  const oversub = Math.max(1, Math.min(3, settings.oversubtraction));
  let appliedMax = 0;

  const outputs = channels.map(() => new Float32Array(length));
  const norm = new Float32Array(length);
  for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
    if ((frameIndex & 255) === 0 && signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    const start = frameIndex * HOP;
    const transient = (frameRms[frameIndex] ?? 0) > medianRms * 1.5;
    const power = frames[frameIndex] ?? new Float64Array(binCount);
    const mix = new Float64Array(FRAME);
    for (const channel of channels) {
      for (let i = 0; i < FRAME; i += 1) {
        mix[i] = (mix[i] ?? 0) + ((channel[start + i] ?? 0) / Math.max(1, channels.length)) * (window[i] ?? 0);
      }
    }
    const spectrum = fftReal(mix);
    for (let bin = 0; bin < binCount; bin += 1) {
      const signalPower = power[bin] ?? 0;
      const noise = noisePower[bin] ?? 0;
      let gain = 1;
      if (settings.mode === "wiener") {
        gain = signalPower / (signalPower + noise * oversub + 1e-12);
      } else {
        gain = Math.max(0, 1 - (noise * oversub) / (signalPower + 1e-12));
      }
      let gainDb = 20 * Math.log10(Math.max(gain, 1e-4));
      gainDb = Math.max(gainDb, -maxReduction);
      if (transient) {
        gainDb = Math.max(gainDb, -6);
      }
      gainDb = Math.max(gainDb, Math.min(0, floor));
      const linear = Math.pow(10, gainDb / 20);
      appliedMax = Math.max(appliedMax, -gainDb);
      spectrum.real[bin] = (spectrum.real[bin] ?? 0) * linear;
      spectrum.imag[bin] = (spectrum.imag[bin] ?? 0) * linear;
    }
    const restored = ifftComplex(spectrum);
    for (let i = 0; i < FRAME; i += 1) {
      const index = start + i;
      if (index >= length) {
        break;
      }
      const windowValue = window[i] ?? 0;
      for (const output of outputs) {
        output[index] = (output[index] ?? 0) + (restored[i] ?? 0) * windowValue;
      }
      norm[index] = (norm[index] ?? 0) + windowValue * windowValue;
    }
  }
  const result = outputs.map((output) => {
    const channel = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      const denominator = norm[i] ?? 0;
      channel[i] = denominator > 1e-6 ? (output[i] ?? 0) / denominator : 0;
    }
    return channel;
  });
  const noiseFloorAfterDb = framePercentileDb(result, 0.1);
  const activeAfterDb = framePercentileDb(result, 0.9);
  const warnings: string[] = [];
  if (appliedMax > 0.1) {
    warnings.push(`DENOISE_MAX_${appliedMax.toFixed(2)}DB`);
  }
  return {
    samples: result,
    warnings,
    noiseFloorBeforeDb,
    noiseFloorAfterDb,
    snrBeforeDb: Math.max(0, activeBeforeDb - noiseFloorBeforeDb),
    snrAfterDb: Math.max(0, activeAfterDb - noiseFloorAfterDb),
  };
}
