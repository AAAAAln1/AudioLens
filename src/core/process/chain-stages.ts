/**
 * 处理链参数读取与阶段实现：滤波、低频单声道化、去齿音与各模块设置。
 *
 * 所有读取都带类型与范围回退；非法值回退到默认值，保证链始终可执行。
 */
import { cascade, highPass, lowPass, type BiquadCoefficients } from "../dsp/biquad";
import { AudioLensError } from "../errors";
import type { ParamState } from "../params/types";
import type { DynamicsSettings } from "./dynamics";
import type { EqSettings } from "./eq";
import type { LoudnessSettings } from "./loudness";
import type { SoftClipSettings } from "./limiter";

/**
 * 读取数字参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退值
 * @returns 数字
 */
export function num(params: ParamState, key: string, fallback: number): number {
  const value = params[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 读取布尔参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退值
 * @returns 布尔值
 */
export function bool(params: ParamState, key: string, fallback: boolean): boolean {
  const value = params[key]?.value;
  return typeof value === "boolean" ? value : fallback;
}

/**
 * 读取枚举参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退值
 * @returns 字符串
 */
export function text(params: ParamState, key: string, fallback: string): string {
  const value = params[key]?.value;
  return typeof value === "string" ? value : fallback;
}

/**
 * 读取数组参数。
 *
 * @param params 参数状态
 * @param key 键
 * @returns 数字数组
 */
export function array(params: ParamState, key: string): number[] {
  const value = params[key]?.value;
  return Array.isArray(value) ? (value as number[]) : [];
}

/**
 * 构建滤波级联：高通总启用，低通可选。
 *
 * @param params 参数状态
 * @param sampleRate 采样率
 * @returns 系数列表
 */
export function filterSections(params: ParamState, sampleRate: number): BiquadCoefficients[] {
  const sections: BiquadCoefficients[] = [];
  const order = Number(text(params, "filter.highPassOrder", "2"));
  const sectionCount = order >= 3 ? 2 : 1;
  const highPassHz = num(params, "filter.highPassHz", 32);
  const highPassQ = num(params, "filter.highPassQ", 0.707);
  for (let i = 0; i < sectionCount; i += 1) {
    sections.push(highPass(sampleRate, highPassHz, highPassQ));
  }
  if (bool(params, "filter.lowPassEnabled", false)) {
    const lowPassHz = Math.min(num(params, "filter.lowPassHz", 24000), sampleRate / 2 - 100);
    const lowPassQ = num(params, "filter.lowPassQ", 0.707);
    for (let i = 0; i < sectionCount; i += 1) {
      sections.push(lowPass(sampleRate, lowPassHz, lowPassQ));
    }
  }
  return sections;
}

/**
 * 应用滤波。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param params 参数状态
 * @returns 新声道
 */
export function applyFilters(
  channels: readonly Float32Array[],
  sampleRate: number,
  params: ParamState,
): Float32Array[] {
  const sections = filterSections(params, sampleRate);
  return channels.map((channel) => cascade(channel, sections));
}

/**
 * 低频单声道化（LR4 分频）。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param frequency 分频点
 * @returns 新声道
 */
export function applyMonoBelow(
  channels: readonly Float32Array[],
  sampleRate: number,
  frequency: number,
): Float32Array[] {
  if (channels.length < 2) {
    return channels.map((channel) => channel.slice());
  }
  const lowCoefficients = [lowPass(sampleRate, frequency, 0.7071), lowPass(sampleRate, frequency, 0.7071)];
  const highCoefficients = [highPass(sampleRate, frequency, 0.7071), highPass(sampleRate, frequency, 0.7071)];
  const lows: Float32Array[] = [];
  const highs: Float32Array[] = [];
  for (const channel of channels) {
    lows.push(cascade(channel, lowCoefficients));
    highs.push(cascade(channel, highCoefficients));
  }
  const monoLow = new Float32Array(channels[0]?.length ?? 0);
  for (let i = 0; i < monoLow.length; i += 1) {
    let sum = 0;
    for (const low of lows) {
      sum += low[i] ?? 0;
    }
    monoLow[i] = sum / Math.max(1, lows.length);
  }
  return highs.map((high) => {
    const output = new Float32Array(high.length);
    for (let i = 0; i < high.length; i += 1) {
      output[i] = (high[i] ?? 0) + (monoLow[i] ?? 0);
    }
    return output;
  });
}

/**
 * 去齿音：带通提取 + 包络动态衰减。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param params 参数状态
 * @param signal 中止信号
 * @returns 新声道
 * @throws AudioLensError 中止
 */
export function applyDeEsser(
  channels: readonly Float32Array[],
  sampleRate: number,
  params: ParamState,
  signal?: AbortSignal,
): Float32Array[] {
  const center = num(params, "filter.deEssHz", 6000);
  const q = num(params, "filter.deEssQ", 1.0);
  const amount = num(params, "filter.deEssAmountDb", 3);
  if (amount <= 0) {
    return channels.map((channel) => channel.slice());
  }
  const high = highPass(sampleRate, Math.max(20, center / 1.4), q);
  const low = lowPass(sampleRate, Math.min(sampleRate / 2 - 100, center * 1.4), q);
  const attack = Math.exp(-1 / 96);
  const release = Math.exp(-1 / 4800);
  return channels.map((channel) => {
    // 两级带通合并为一次级联，逐采样顺序一致，结果与分两次处理逐位相同。
    const band = cascade(channel, [high, low]);
    const output = new Float32Array(channel.length);
    let envelope = 0;
    for (let i = 0; i < channel.length; i += 1) {
      if ((i & 4095) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      const detector = Math.abs(band[i] ?? 0);
      if (detector <= envelope) {
        envelope = Math.max(detector, envelope * release);
      } else {
        envelope = attack * envelope + (1 - attack) * detector;
      }
      const envelopeDb = 20 * Math.log10(Math.max(envelope, 1e-6));
      const reduction = envelopeDb > -30 ? Math.min(amount, (envelopeDb + 30) * 0.5) : 0;
      const bandValue = band[i] ?? 0;
      output[i] = (channel[i] ?? 0) - bandValue + bandValue * Math.pow(10, -reduction / 20);
    }
    return output;
  });
}

/**
 * 构建软削波设置。
 *
 * @param params 参数状态
 * @returns 设置
 */
export function softClipSettings(params: ParamState): SoftClipSettings {
  const type = text(params, "peak.clipType", "tanh");
  return {
    knee: num(params, "peak.softClipKnee", 0.45),
    ceiling: num(params, "peak.softClipCeiling", 0.95),
    type: type === "atan" || type === "cubic" ? type : "tanh",
    mix: num(params, "peak.clipMix", 1.0),
  };
}

/**
 * 构建 EQ 设置。
 *
 * @param params 参数状态
 * @returns 设置
 */
export function eqSettings(params: ParamState): EqSettings {
  const fftSize = Number(text(params, "eq.fftSize", "4096"));
  return {
    fftSize: fftSize === 2048 || fftSize === 8192 ? fftSize : 4096,
    iterations: Math.round(num(params, "eq.iterations", 2)),
    step: num(params, "eq.step", 0.85),
    smoothingBins: Math.round(num(params, "eq.smoothingBins", 9)),
    onlyCut: bool(params, "eq.onlyCut", false),
    maxBoostDb: array(params, "eq.maxBoost"),
    maxCutDb: array(params, "eq.maxCut"),
    targetDb: array(params, "eq.target"),
  };
}

/**
 * 构建动态设置。
 *
 * @param params 参数状态
 * @returns 设置
 */
export function dynamicsSettings(params: ParamState): DynamicsSettings {
  const bandCount = text(params, "dynamics.bandCount", "4") === "1" ? 1 : 4;
  return {
    enabled: bool(params, "dynamics.enabled", true),
    thresholdDb: num(params, "dynamics.thresholdDb", -30),
    maxBoostDb: num(params, "dynamics.maxBoostDb", 4),
    ratio: num(params, "dynamics.ratio", 2),
    attackSamples: Math.round(num(params, "dynamics.attackSamples", 480)),
    releaseSamples: Math.round(num(params, "dynamics.releaseSamples", 9600)),
    bandCount,
    crossoverHz: array(params, "dynamics.crossoverHz"),
    lookaheadSamples: Math.round(num(params, "dynamics.lookaheadSamples", 0)),
    stereoLink: bool(params, "dynamics.stereoLink", true),
  };
}

/**
 * 构建响度设置。
 *
 * @param params 参数状态
 * @returns 设置
 */
export function loudnessSettings(params: ParamState): LoudnessSettings {
  const targetTruePeakDbtp = num(params, "loudness.targetTruePeakDbtp", -1);
  return {
    targetLufs: num(params, "loudness.targetLufs", -16),
    targetTruePeakDbtp,
    lraProtection: bool(params, "loudness.lraProtection", true),
    peak: {
      targetTruePeakDbtp,
      limiterMarginDb: num(params, "peak.limiterMarginDb", 0.8),
      maxIterations: Math.round(num(params, "peak.peakIterations", 4)),
      softClip: softClipSettings(params),
    },
  };
}
