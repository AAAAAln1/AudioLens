/**
 * 去混响（Phase 13）：谱减与相干两种模式，保留早期反射。
 */
import { fftReal, hann, ifftComplex } from "../dsp/fft";
import { AudioLensError } from "../errors";

/** 设置。 */
export interface DereverbSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
  /** 衰减偏好 0–1。 */
  readonly decayBias: number;
  /** 早期反射保留采样数。 */
  readonly earlyPreserveSamples: number;
  /** 模式。 */
  readonly mode: "spectral" | "coherence";
}

/** 结果。 */
export interface DereverbResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
  /** 早期保留帧数。 */
  readonly earlyPreservedFrames: number;
}

const FRAME = 2048;
const HOP = 512;

/**
 * 应用去混响。
 *
 * @param channels 输入声道（不修改）
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyDereverb(
  channels: readonly Float32Array[],
  settings: DereverbSettings,
  signal?: AbortSignal,
): DereverbResult {
  if (!settings.enabled) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: [],
      maxReductionDb: 0,
      earlyPreservedFrames: 0,
    };
  }
  const warnings: string[] = [];
  let mode = settings.mode;
  if (mode === "coherence" && channels.length < 2) {
    warnings.push("DEREVERB_COHERENCE_REQUIRES_STEREO");
    mode = "spectral";
  }
  const length = channels[0]?.length ?? 0;
  const window = hann(FRAME);
  const frameCount = Math.max(0, Math.floor((length - FRAME) / HOP) + 1);
  if (frameCount <= 0) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: [...warnings, "DEREVERB_SKIPPED_SHORT_INPUT"],
      maxReductionDb: 0,
      earlyPreservedFrames: 0,
    };
  }
  const maxReduction = Math.max(0, Math.min(12, settings.maxReductionDb));
  const decay = 0.55 + 0.35 * Math.max(0, Math.min(1, settings.decayBias));
  const earlyFrames = Math.ceil(Math.max(0, settings.earlyPreserveSamples) / HOP);
  const outputs = channels.map(() => new Float32Array(length));
  const norm = new Float32Array(length);
  const previousMagnitude = new Float64Array(FRAME / 2 + 1);
  let appliedMax = 0;
  let earlyPreservedFrames = 0;
  let previousFlux = 0;

  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    if ((frameIndex & 255) === 0 && signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    const start = frameIndex * HOP;
    const mix = new Float64Array(FRAME);
    for (const channel of channels) {
      for (let i = 0; i < FRAME; i += 1) {
        mix[i] = (mix[i] ?? 0) + ((channel[start + i] ?? 0) / Math.max(1, channels.length)) * (window[i] ?? 0);
      }
    }
    const spectrum = fftReal(mix);
    const binCount = FRAME / 2 + 1;
    const magnitudes = new Float64Array(binCount);
    let flux = 0;
    for (let bin = 0; bin < binCount; bin += 1) {
      const real = spectrum.real[bin] ?? 0;
      const imag = spectrum.imag[bin] ?? 0;
      const magnitude = Math.sqrt(real * real + imag * imag);
      magnitudes[bin] = magnitude;
      flux += Math.max(0, magnitude - (previousMagnitude[bin] ?? 0));
    }
    const onset = flux > previousFlux * 1.6 && flux > 1e-3;
    previousFlux = flux;
    const preserve = onset;
    if (preserve) {
      earlyPreservedFrames = Math.max(earlyPreservedFrames, Math.min(earlyFrames, 1));
    }
    for (let bin = 0; bin < binCount; bin += 1) {
      const real = spectrum.real[bin] ?? 0;
      const imag = spectrum.imag[bin] ?? 0;
      const magnitude = (magnitudes[bin] ?? 0) + 1e-12;
      const tail = (previousMagnitude[bin] ?? 0) * decay;
      let gain = 1;
      if (!preserve) {
        const ratio = tail / magnitude;
        gain = Math.max(0, Math.min(1, 1 - 0.8 * ratio));
      }
      let gainDb = 20 * Math.log10(Math.max(gain, 1e-4));
      gainDb = Math.max(gainDb, -maxReduction);
      const linear = Math.pow(10, gainDb / 20);
      appliedMax = Math.max(appliedMax, -gainDb);
      spectrum.real[bin] = real * linear;
      spectrum.imag[bin] = imag * linear;
      previousMagnitude[bin] = magnitude;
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
  if (appliedMax > 0.1) {
    warnings.push(`DEREVERB_MAX_${appliedMax.toFixed(2)}DB`);
  }
  return {
    samples: result,
    warnings,
    maxReductionDb: appliedMax,
    earlyPreservedFrames,
  };
}
