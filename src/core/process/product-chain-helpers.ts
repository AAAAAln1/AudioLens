/**
 * 产品处理链的纯工具函数：参数读取、阶段指标、增益/DC、滤波、去点击、去哼声、
 * 动态 EQ band、EQ 设置与软削波设置。
 *
 * 从 product-chain.ts 拆出，保持单文件行数受控；不改变任何 DSP 行为。
 */
import { cascade, highPass, lowPass, peaking, type BiquadCoefficients } from "../dsp/biquad";
import { integratedLufs, truePeakDbtp } from "../dsp/loudness";
import type { ParamState } from "../params/types";
import type { DynamicEqBandSettings } from "./dynamic-eq";
import type { EqSettings } from "./eq";
import type { SoftClipSettings } from "./limiter";
import type { StageMetrics } from "./types";

/**
 * 读取数字参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退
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
 * @param fallback 回退
 * @returns 布尔
 */
export function bool(params: ParamState, key: string, fallback: boolean): boolean {
  const value = params[key]?.value;
  return typeof value === "boolean" ? value : fallback;
}

/**
 * 读取文本参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退
 * @returns 文本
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
 * 计算轻量阶段指标。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @returns 指标
 */
export function stageMetrics(
  channels: readonly Float32Array[],
  sampleRate: number,
  full = true,
  previous?: StageMetrics,
): StageMetrics {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      peak = Math.max(peak, Math.abs(channel[i] ?? 0));
    }
  }
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -120;
  if (!full && previous) {
    return { peakDb, lufs: previous.lufs, truePeakDbtp: previous.truePeakDbtp };
  }
  const lufs = integratedLufs(channels, sampleRate);
  const peakDbtp = truePeakDbtp(channels, sampleRate);
  return {
    peakDb,
    lufs: Number.isFinite(lufs) ? lufs : -120,
    truePeakDbtp: Number.isFinite(peakDbtp) ? peakDbtp : -120,
  };
}

/**
 * 施加线性增益。
 *
 * @param channels 声道
 * @param gain 增益
 * @returns 新声道
 */
export function applyGain(channels: readonly Float32Array[], gain: number): Float32Array[] {
  return channels.map((channel) => {
    const output = new Float32Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      output[i] = (channel[i] ?? 0) * gain;
    }
    return output;
  });
}

/**
 * 去除 DC。
 *
 * @param channels 声道
 * @returns 新声道
 */
export function removeDc(channels: readonly Float32Array[]): Float32Array[] {
  return channels.map((channel) => {
    let sum = 0;
    for (let i = 0; i < channel.length; i += 1) {
      sum += channel[i] ?? 0;
    }
    const mean = channel.length > 0 ? sum / channel.length : 0;
    const output = new Float32Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      output[i] = (channel[i] ?? 0) - mean;
    }
    return output;
  });
}

/**
 * 构建滤波级联。
 *
 * @param params 参数
 * @param sampleRate 采样率
 * @returns 系数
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
 * 低频单声道化。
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
 * 去爆音：5 点中值滤波替换孤立尖峰。
 *
 * @param channels 声道
 * @returns 结果
 */
export function deClick(channels: readonly Float32Array[]): { samples: Float32Array[]; count: number } {
  let count = 0;
  const samples = channels.map((channel) => {
    const output = channel.slice();
    for (let i = 2; i < output.length - 2; i += 1) {
      const window = [
        channel[i - 2] ?? 0,
        channel[i - 1] ?? 0,
        channel[i] ?? 0,
        channel[i + 1] ?? 0,
        channel[i + 2] ?? 0,
      ].sort((a, b) => a - b);
      const median = window[2] ?? 0;
      if (Math.abs((channel[i] ?? 0) - median) > 0.35) {
        output[i] = median;
        count += 1;
      }
    }
    return output;
  });
  return { samples, count };
}

/**
 * 去哼声：50/60Hz 及谐波窄带衰减。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param baseHz 基频
 * @returns 新声道
 */
export function deHum(channels: readonly Float32Array[], sampleRate: number, baseHz: number): Float32Array[] {
  const sections: BiquadCoefficients[] = [];
  for (let harmonic = 1; harmonic <= 3; harmonic += 1) {
    const frequency = baseHz * harmonic;
    if (frequency < sampleRate / 2 - 100) {
      sections.push(peaking(sampleRate, frequency, 20, -18));
    }
  }
  return channels.map((channel) => cascade(channel, sections));
}

/**
 * 构建动态 EQ band。
 *
 * @param params 参数
 * @returns band 列表
 */
export function dynamicEqBands(params: ParamState): DynamicEqBandSettings[] {
  const count = Math.max(1, Math.min(6, Math.round(num(params, "dynamicEq.bandCount", 3))));
  const bands: DynamicEqBandSettings[] = [];
  for (let band = 1; band <= count; band += 1) {
    const prefix = `dynamicEq.band${band}`;
    bands.push({
      frequencyHz: num(params, `${prefix}.frequencyHz`, 1000),
      q: num(params, `${prefix}.q`, 1),
      thresholdDb: num(params, `${prefix}.thresholdDb`, -30),
      ratio: num(params, `${prefix}.ratio`, 2),
      rangeDb: num(params, `${prefix}.rangeDb`, -6),
      attackSamples: Math.round(num(params, `${prefix}.attackSamples`, 480)),
      releaseSamples: Math.round(num(params, `${prefix}.releaseSamples`, 9600)),
      sidechainHz: num(params, `${prefix}.sidechainHz`, 1000),
    });
  }
  return bands;
}

/**
 * 构建 EQ 设置。
 *
 * @param params 参数
 * @param targetOverride 目标覆盖
 * @returns 设置
 */
export function eqSettings(params: ParamState, targetOverride: readonly number[] | null): EqSettings {
  const fftSize = Number(text(params, "eq.fftSize", "4096"));
  const target = targetOverride ? targetOverride : array(params, "eq.target");
  return {
    fftSize: fftSize === 2048 || fftSize === 8192 ? fftSize : 4096,
    iterations: Math.round(num(params, "eq.iterations", 2)),
    step: num(params, "eq.step", 0.85),
    smoothingBins: Math.round(num(params, "eq.smoothingBins", 9)),
    onlyCut: bool(params, "eq.onlyCut", false),
    maxBoostDb: array(params, "eq.maxBoost"),
    maxCutDb: array(params, "eq.maxCut"),
    targetDb: target,
  };
}

/**
 * 构建软削波设置。
 *
 * @param params 参数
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
