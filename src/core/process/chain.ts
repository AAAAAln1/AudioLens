/**
 * 固定处理链。
 *
 * 阶段顺序固定，禁止调整；每个阶段返回新数组，阶段边界检查中止信号。
 */
import { integratedLufs, truePeakDbtp } from "../dsp/loudness";
import { AudioLensError } from "../errors";
import { measure } from "../measure/index";
import type { MeasurementResult } from "../measure/types";
import type { ParamState } from "../params/types";
import { validateState } from "../params/validate";
import {
  applyDeEsser,
  applyFilters,
  applyMonoBelow,
  bool,
  dynamicsSettings,
  eqSettings,
  loudnessSettings,
  num,
  softClipSettings,
} from "./chain-stages";
import { declip } from "./declip";
import { applyDynamics } from "./dynamics";
import { closedLoopEq } from "./eq";
import { normalizeLoudness } from "./loudness";
import { convergeTruePeak, softClipChannels } from "./limiter";
import type { ProcessResult, ProcessStageCallback, ProcessStageTrace, StageMetrics } from "./types";
import { validateProcessingResult } from "./validate";

/** 固定阶段名称（与开发计划 7.2.2 一致）。 */
export const STAGE_NAMES = [
  "参数校验",
  "预增益",
  "DC 去除",
  "Declip",
  "高通/低通滤波",
  "低频单声道化",
  "闭环 EQ",
  "四分频向上压缩",
  "去齿音",
  "响度归一",
  "软削波",
  "峰值收敛",
  "输出前校验",
] as const;

const TOTAL_STAGES = STAGE_NAMES.length;

/**
 * 计算轻量阶段指标。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param full 是否计算完整指标
 * @param previous 上一阶段指标
 * @returns 阶段指标
 */
function stageMetrics(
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
 * 施加恒定线性增益。
 *
 * @param channels 声道
 * @param gain 增益
 * @returns 新声道
 */
function applyGain(channels: readonly Float32Array[], gain: number): Float32Array[] {
  return channels.map((channel) => {
    const output = new Float32Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      output[i] = (channel[i] ?? 0) * gain;
    }
    return output;
  });
}

/**
 * 去除每声道 DC。
 *
 * @param channels 声道
 * @returns 新声道
 */
function removeDc(channels: readonly Float32Array[]): Float32Array[] {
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
 * 计算确定性指纹：FNV-1a 64-bit，对 float32 位模式（小端字节序）。
 *
 * @param channels 声道
 * @returns 16 位十六进制字符串
 */
export function computeFingerprint(channels: readonly Float32Array[]): string {
  // FNV-1a 64-bit 用 32 位高低字实现，避免逐字节 BigInt。
  // prime = 0x100000001b3 = 2^40 + 0x1b3。
  let low = 0x84222325;
  let high = 0xcbf29ce4;
  const view = new DataView(new ArrayBuffer(4));
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      view.setFloat32(0, channel[i] ?? 0, true);
      for (let byteIndex = 0; byteIndex < 4; byteIndex += 1) {
        low = (low ^ view.getUint8(byteIndex)) >>> 0;
        const a0 = low & 0xffff;
        const a1 = low >>> 16;
        const a2 = high & 0xffff;
        const a3 = high >>> 16;
        let product = a0 * 0x1b3;
        const r0 = product & 0xffff;
        let carry = Math.floor(product / 0x10000);
        product = a1 * 0x1b3 + carry;
        const r1 = product & 0xffff;
        carry = Math.floor(product / 0x10000);
        product = a2 * 0x1b3 + carry;
        const r2 = product & 0xffff;
        carry = Math.floor(product / 0x10000);
        product = a3 * 0x1b3 + carry;
        const r3 = product & 0xffff;
        const shifted = ((low & 0xffffff) << 8) >>> 0;
        low = (r0 | (r1 << 16)) >>> 0;
        high = ((r2 | (r3 << 16)) + shifted) >>> 0;
      }
    }
  }
  return `${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`;
}

/**
 * 执行固定处理链。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param params 参数状态
 * @param signal 中止信号（未传入时使用空信号）
 * @param onStage 阶段回调
 * @param options 选项
 * @returns 处理结果
 * @throws AudioLensError 参数非法、处理中止或输出非法
 */
export interface ChainOptions {
  /** 复用已完成的处理前测量；采样率与长度必须一致。 */
  readonly metricsBefore?: MeasurementResult;
}

export async function process(
  channels: readonly Float32Array[],
  sampleRate: number,
  params: ParamState,
  signal?: AbortSignal,
  onStage?: ProcessStageCallback,
  options: ChainOptions = {},
): Promise<ProcessResult> {
  const validation = validateState(params);
  if (!validation.ok) {
    throw new AudioLensError("PARAM_INVALID", validation.message);
  }
  if (channels.length < 1 || channels.length > 2) {
    throw new AudioLensError("PARAM_INVALID", `声道数非法：${channels.length}`);
  }
  const length = channels[0]?.length ?? 0;
  const effectiveSignal = signal ?? new AbortController().signal;
  const shouldYield = signal !== undefined;
  const cached = options.metricsBefore;
  const metricsBefore =
    cached && cached.sampleRate === sampleRate && cached.samplesPerChannel === length
      ? cached
      : measure(channels, sampleRate);
  let working: Float32Array[] = channels.map((channel) => channel.slice());
  const stages: ProcessStageTrace[] = [];
  const warnings: string[] = [];
  let previous: StageMetrics = {
    peakDb: metricsBefore.peakDb,
    lufs: metricsBefore.lufs,
    truePeakDbtp: metricsBefore.truePeakDbtp,
  };
  let completed = 0;

  const pushStage = async (
    name: string,
    nextChannels: Float32Array[],
    stageWarnings: string[],
    fullMetrics = false,
  ): Promise<void> => {
    const next = stageMetrics(nextChannels, sampleRate, fullMetrics, previous);
    stages.push({
      name,
      inputPeakDb: previous.peakDb,
      outputPeakDb: next.peakDb,
      inputLufs: previous.lufs,
      outputLufs: next.lufs,
      inputTruePeakDbtp: previous.truePeakDbtp,
      outputTruePeakDbtp: next.truePeakDbtp,
      warnings: stageWarnings,
    });
    warnings.push(...stageWarnings);
    working = nextChannels;
    previous = next;
    completed += 1;
    onStage?.({ stageName: name, completedStages: completed, totalStages: TOTAL_STAGES });
    if (shouldYield) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    if (effectiveSignal.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
  };

  await pushStage(STAGE_NAMES[0], working, []);

  let peak = 0;
  for (const channel of working) {
    for (let i = 0; i < channel.length; i += 1) {
      peak = Math.max(peak, Math.abs(channel[i] ?? 0));
    }
  }
  const preGain = peak > 0 ? Math.pow(10, -3 / 20) / peak : 1;
  await pushStage(STAGE_NAMES[1], applyGain(working, preGain), [
    `PRE_GAIN_DB_${(20 * Math.log10(preGain)).toFixed(2)}`,
  ]);

  if (bool(params, "peak.dcRemoval", true)) {
    working = removeDc(working);
  }
  await pushStage(STAGE_NAMES[2], working, []);

  let declipWarnings: string[] = [];
  if (bool(params, "peak.declip", true)) {
    const result = declip(working, num(params, "diagnosis.clippingLevel", 0.9985), effectiveSignal);
    working = result.samples;
    declipWarnings = result.warnings;
  }
  await pushStage(STAGE_NAMES[3], working, declipWarnings);

  working = applyFilters(working, sampleRate, params);
  await pushStage(STAGE_NAMES[4], working, []);

  if (bool(params, "filter.monoBelowEnabled", false)) {
    working = applyMonoBelow(working, sampleRate, num(params, "filter.monoBelowHz", 150));
  }
  await pushStage(STAGE_NAMES[5], working, []);

  let eqWarnings: readonly string[] = [];
  if (bool(params, "eq.enabled", true)) {
    const result = closedLoopEq(working, sampleRate, eqSettings(params), effectiveSignal);
    working = result.samples;
    eqWarnings = result.warnings;
  }
  await pushStage(STAGE_NAMES[6], working, [...eqWarnings]);

  let dynamicsWarnings: string[] = [];
  if (bool(params, "dynamics.enabled", true)) {
    const result = applyDynamics(working, sampleRate, dynamicsSettings(params), effectiveSignal);
    working = result.samples;
    dynamicsWarnings = result.warnings;
  }
  await pushStage(STAGE_NAMES[7], working, dynamicsWarnings);

  if (bool(params, "filter.deEssEnabled", true)) {
    working = applyDeEsser(working, sampleRate, params, effectiveSignal);
  }
  await pushStage(STAGE_NAMES[8], working, []);

  let loudnessWarnings: string[] = [];
  if (bool(params, "loudness.enabled", true) && bool(params, "loudness.normalize", true)) {
    const result = normalizeLoudness(working, sampleRate, loudnessSettings(params), effectiveSignal);
    working = result.samples;
    loudnessWarnings = result.warnings;
  }
  await pushStage(STAGE_NAMES[9], working, loudnessWarnings);

  working = softClipChannels(working, softClipSettings(params), effectiveSignal);
  await pushStage(STAGE_NAMES[10], working, []);

  const converged = convergeTruePeak(working, sampleRate, loudnessSettings(params).peak, effectiveSignal);
  working = converged.samples;
  await pushStage(STAGE_NAMES[11], working, converged.warnings, true);

  validateProcessingResult(working, length);
  await pushStage(STAGE_NAMES[12], working, []);

  const metricsAfter = measure(working, sampleRate);
  return {
    samples: working,
    sampleRate,
    stages,
    metricsBefore,
    metricsAfter,
    warnings: Array.from(new Set(warnings)),
    deterministicFingerprint: computeFingerprint(working),
  };
}
