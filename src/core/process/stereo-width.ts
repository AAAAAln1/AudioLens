/**
 * 立体声宽度与单声道兼容（Phase 13）：LR4 分频 + M/S 宽度 + 相关度保护。
 */
import { cascade, highPass, lowPass, type BiquadCoefficients } from "../dsp/biquad";
import { AudioLensError } from "../errors";

/** 设置。 */
export interface StereoWidthSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 整体宽度百分比。 */
  readonly widthPercent: number;
  /** 低频单声道化分频点 Hz。 */
  readonly monoBelowHz: number;
  /** 低频宽度百分比。 */
  readonly lowWidthPercent: number;
  /** 中频宽度百分比。 */
  readonly midWidthPercent: number;
  /** 高频宽度百分比。 */
  readonly highWidthPercent: number;
  /** 相关度保护。 */
  readonly correlationGuard: boolean;
}

/** 结果。 */
export interface StereoWidthResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 处理前相关度。 */
  readonly correlationBefore: number;
  /** 处理后相关度。 */
  readonly correlationAfter: number;
  /** 单声道折叠损失 dB。 */
  readonly monoLossDb: number;
}

/**
 * 计算相关系数。
 *
 * @param left 左
 * @param right 右
 * @returns 相关系数
 */
function correlationOf(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length);
  let sumLeft = 0;
  let sumRight = 0;
  for (let i = 0; i < length; i += 1) {
    sumLeft += left[i] ?? 0;
    sumRight += right[i] ?? 0;
  }
  const meanLeft = sumLeft / Math.max(1, length);
  const meanRight = sumRight / Math.max(1, length);
  let covariance = 0;
  let varianceLeft = 0;
  let varianceRight = 0;
  for (let i = 0; i < length; i += 1) {
    const l = (left[i] ?? 0) - meanLeft;
    const r = (right[i] ?? 0) - meanRight;
    covariance += l * r;
    varianceLeft += l * l;
    varianceRight += r * r;
  }
  if (varianceLeft <= 0 || varianceRight <= 0) {
    return 1;
  }
  return Math.max(-1, Math.min(1, covariance / Math.sqrt(varianceLeft * varianceRight)));
}

/**
 * 计算单声道折叠损失 dB。
 *
 * @param left 左
 * @param right 右
 * @returns 损失
 */
function monoLossOf(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length);
  let stereoEnergy = 0;
  let monoEnergy = 0;
  for (let i = 0; i < length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    stereoEnergy += (l * l + r * r) / 2;
    const mid = (l + r) / 2;
    monoEnergy += mid * mid;
  }
  if (stereoEnergy <= 0 || monoEnergy <= 0) {
    return 0;
  }
  return Math.max(0, 10 * Math.log10(stereoEnergy / monoEnergy));
}

/**
 * 应用宽度到单个声道对。
 *
 * @param left 左
 * @param right 右
 * @param gain 宽度增益
 * @param target 输出
 */
function applyWidth(left: Float32Array, right: Float32Array, gain: number, target: [Float32Array, Float32Array]): void {
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    const mid = (l + r) / 2;
    const side = ((l - r) / 2) * gain;
    target[0][i] = mid + side;
    target[1][i] = mid - side;
  }
}

/**
 * 应用立体声宽度。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyStereoWidth(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: StereoWidthSettings,
  signal?: AbortSignal,
): StereoWidthResult {
  if (!settings.enabled || channels.length < 2) {
    const copy = channels.map((channel) => channel.slice());
    return {
      samples: copy,
      warnings: settings.enabled && channels.length < 2 ? ["STEREO_MONO_BYPASS"] : [],
      correlationBefore: 1,
      correlationAfter: 1,
      monoLossDb: 0,
    };
  }
  const left = channels[0];
  const right = channels[1];
  if (!left || !right) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: ["STEREO_MONO_BYPASS"],
      correlationBefore: 1,
      correlationAfter: 1,
      monoLossDb: 0,
    };
  }
  const correlationBefore = correlationOf(left, right);
  const width = Math.max(0, Math.min(200, settings.widthPercent)) / 100;
  const lowSplit = settings.monoBelowHz > 0 ? Math.min(settings.monoBelowHz, sampleRate / 2 - 200) : 120;
  const highSplit = Math.min(4000, sampleRate / 2 - 500);
  const lowSections: BiquadCoefficients[] = [
    lowPass(sampleRate, lowSplit, 0.7071),
    lowPass(sampleRate, lowSplit, 0.7071),
  ];
  const midHighSections: BiquadCoefficients[] = [
    lowPass(sampleRate, highSplit, 0.7071),
    lowPass(sampleRate, highSplit, 0.7071),
  ];
  const midLowSections: BiquadCoefficients[] = [
    highPass(sampleRate, lowSplit, 0.7071),
    highPass(sampleRate, lowSplit, 0.7071),
  ];
  const highSections: BiquadCoefficients[] = [
    highPass(sampleRate, highSplit, 0.7071),
    highPass(sampleRate, highSplit, 0.7071),
  ];

  const lowLeft = cascade(left, lowSections);
  const lowRight = cascade(right, lowSections);
  const midLeft = cascade(cascade(left, midLowSections), midHighSections);
  const midRight = cascade(cascade(right, midLowSections), midHighSections);
  const highLeft = cascade(left, highSections);
  const highRight = cascade(right, highSections);

  const guardActive = settings.correlationGuard && correlationBefore < 0.3;
  const globalGain = guardActive ? Math.min(1, width) : width;
  const lowGain = settings.monoBelowHz > 0 ? 0 : (settings.lowWidthPercent / 100) * globalGain;
  const midGain = (settings.midWidthPercent / 100) * globalGain;
  const highGain = (settings.highWidthPercent / 100) * globalGain;

  const lowOut: [Float32Array, Float32Array] = [new Float32Array(left.length), new Float32Array(right.length)];
  const midOut: [Float32Array, Float32Array] = [new Float32Array(left.length), new Float32Array(right.length)];
  const highOut: [Float32Array, Float32Array] = [new Float32Array(left.length), new Float32Array(right.length)];
  applyWidth(lowLeft, lowRight, lowGain, lowOut);
  applyWidth(midLeft, midRight, midGain, midOut);
  applyWidth(highLeft, highRight, highGain, highOut);

  const outputLeft = new Float32Array(left.length);
  const outputRight = new Float32Array(right.length);
  for (let i = 0; i < left.length; i += 1) {
    if ((i & 8191) === 0 && signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    outputLeft[i] = (lowOut[0][i] ?? 0) + (midOut[0][i] ?? 0) + (highOut[0][i] ?? 0);
    outputRight[i] = (lowOut[1][i] ?? 0) + (midOut[1][i] ?? 0) + (highOut[1][i] ?? 0);
  }
  const correlationAfter = correlationOf(outputLeft, outputRight);
  const monoLossDb = monoLossOf(outputLeft, outputRight);
  const warnings: string[] = [];
  if (guardActive) {
    warnings.push("STEREO_CORRELATION_GUARD");
  }
  if (correlationAfter < correlationBefore - 0.05) {
    warnings.push("STEREO_CORRELATION_DROP");
  }
  return {
    samples: [outputLeft, outputRight],
    warnings,
    correlationBefore,
    correlationAfter,
    monoLossDb,
  };
}
