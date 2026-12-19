/**
 * 产品链分块阶段工厂与单遍执行器。
 *
 * 每个 pass 从音频来源读取固定块，按 19 段顺序推送；收集器在指定阶段边界
 * 抽取统计（EQ 功率谱、响度、真峰值、阶段峰值），供规划器使用。
 */
import type { AudioInput } from "../audio/AudioSource";
import { isAudioSource, readAudioInput } from "../audio/AudioSource";
import type { BiquadCoefficients } from "../dsp/biquad";
import { AudioLensError } from "../errors";
import { StreamingLoudness, StreamingTruePeak } from "../measure/streaming-loudness";
import { PowerSpectrumAccumulator, StreamingFrameSource } from "../measure/streaming-frames";
import type { ParamState } from "../params/types";
import type { SoftClipSettings } from "./limiter";
import type { AutomationPlan, DeclipPlan } from "./chunk-stages/linear";
import {
  DeClickStage,
  DeHumStage,
  DeclipStage,
  FilterStage,
  InputGainDcStage,
  MonoBelowStage,
} from "./chunk-stages/linear";
import { DenoiseStage, DereverbStage, EqStage, type DenoisePlan, type DereverbPlan } from "./chunk-stages/spectral";
import {
  CompressorStage,
  DeEsserStage,
  DynamicEqStage,
  SaturationStage,
  StereoWidthStage,
  TransientStage,
} from "./chunk-stages/dynamic";
import { LoudnessStage, PeakStage, type StaticOp } from "./chunk-stages/level";
import type { ProductPlan } from "./product-plan";
import type { ChunkStage, StageContext, StageEmit } from "./chunked";
import { softClipSettings } from "./product-chain-helpers";

/** 简单直通阶段。 */
export class CopyStage implements ChunkStage {
  /**
   * @param moduleId 模块 ID
   */
  constructor(readonly moduleId: string) {}

  /**
   * 直通当前块。处理链首段和电平段各自拥有输出，旁路无需再复制。
   *
   * @param input 输入
   * @returns 输出
   */
  push(input: Float32Array[]): StageEmit {
    return {
      output: input,
      state: { moduleId: this.moduleId, data: {} },
      warnings: [],
    };
  }
}

/** EQ 功率谱收集器（4096/1024，与 streamPower 同口径）。 */
export class EqPowerFrames {
  private readonly accumulator = new PowerSpectrumAccumulator(4096);
  private readonly source: StreamingFrameSource;

  /**
   * @param totalSamples 总采样数
   */
  constructor(totalSamples: number) {
    this.source = new StreamingFrameSource(
      { fftSize: 4096, hopSize: 1024, padLeft: 3072, padRight: 4096 },
      totalSamples,
      (frame) => this.accumulator.push(frame),
    );
  }

  /**
   * 推入一块多声道数据。
   *
   * @param channels 声道
   */
  push(channels: readonly Float32Array[]): void {
    const mono = new Float32Array(channels[0]?.length ?? 0);
    for (let i = 0; i < mono.length; i += 1) {
      let sum = 0;
      for (const channel of channels) {
        sum += channel[i] ?? 0;
      }
      mono[i] = sum / Math.max(1, channels.length);
    }
    this.source.push(mono);
  }

  /**
   * 结束并返回平均功率谱（不按窗能量归一，与整段 EQ 一致）。
   *
   * @returns 平均功率谱
   */
  finish(): Float64Array {
    this.source.finish();
    const frames = Math.max(1, this.accumulator.frameCount);
    const result = new Float64Array(this.accumulator.bins);
    for (let k = 0; k < this.accumulator.bins; k += 1) {
      result[k] = (this.accumulator.power[k] ?? 0) / frames;
    }
    return result;
  }
}

/** 阶段边界收集器。 */
export interface PassCollectors {
  /** 第 9 段输入的平均功率谱。 */
  readonly eqPower?: EqPowerFrames;
  /** 第 16 段输入（响度阶段输入）的响度与真峰值。 */
  readonly inputStats?: { readonly loudness: StreamingLoudness; readonly truePeak: StreamingTruePeak };
  /** 第 16 段输出（响度阶段输出）的响度与真峰值。 */
  readonly loudnessStats?: { readonly loudness: StreamingLoudness; readonly truePeak: StreamingTruePeak };
  /** 第 17 段输出（峰值阶段输出）的真峰值。 */
  readonly peakStats?: StreamingTruePeak;
  /** 各阶段输出峰值（按模块 ID）。 */
  readonly stagePeaks?: Map<string, number>;
  /** 各阶段输入峰值（按模块 ID）。 */
  readonly stageInputPeaks?: Map<string, number>;
  /** 各阶段警告（按模块 ID）。 */
  readonly stageWarnings?: Map<string, string[]>;
}

/** 单遍执行选项。 */
export interface PassOptions {
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 块大小。 */
  readonly chunkSamples?: number;
  /** 进度回调。 */
  readonly onChunk?: (info: { chunkIndex: number; totalChunks: number; stageName: string; elapsedMs: number }) => void;
  /** 阶段开始回调（每个阶段首次推入输入时触发一次）。 */
  readonly onStage?: (index: number, moduleId: string) => void;
  /** 只执行到指定阶段索引（含）。 */
  readonly stopAfter?: number;
  /** 只需要频谱或响度的遍次可以跳过阶段峰值。 */
  readonly recordPeaks?: boolean;
  /** 保存这一遍的逐块输出，保留延迟阶段的空块和尾块。 */
  readonly capture?: { readonly length: number; push(block: Float32Array[]): void };
  /** 从已完成的阶段继续，绝不重新切块。 */
  readonly resume?: { readonly start: number; readonly blocks: readonly Float32Array[][]; readonly pass: PassResult };
}

/** 单遍结果。 */
export interface PassResult {
  /** 阶段输出峰值。 */
  readonly stagePeaks: Map<string, number>;
  /** 阶段输入峰值。 */
  readonly stageInputPeaks: Map<string, number>;
  /** 首次产生警告的块序号，供分段重放恢复原始顺序。 */
  readonly firstWarnings: ReadonlyMap<string, number>;
}

/**
 * 构建 19 段阶段列表。
 *
 * @param plan 计划
 * @param params 参数
 * @param sampleRate 采样率
 * @param channels 声道数
 * @param totalSamples 总采样数
 * @param loudnessOps 响度操作（测量时覆盖计划）
 * @param peakOps 峰值操作（测量时覆盖计划）
 * @returns 阶段列表
 */
export function buildStages(
  plan: ProductPlan,
  params: ParamState,
  sampleRate: number,
  channels: number,
  totalSamples: number,
  loudnessOps: readonly StaticOp[] = plan.loudnessOps,
  peakOps: readonly StaticOp[] = plan.peakOps,
): ChunkStage[] {
  const softClip = softClipSettings(params);
  return [
    new InputGainDcStage(plan.preGain, plan.dcMean, plan.automation, totalSamples),
    plan.declip ? new DeclipStage(plan.declip, channels) : new CopyStage("declip"),
    plan.deClick ? new DeClickStage(channels) : new CopyStage("de-click"),
    plan.hum.hum50 || plan.hum.hum60
      ? new DeHumStage(channels, sampleRate, plan.hum.hum50, plan.hum.hum60)
      : new CopyStage("de-hum"),
    plan.denoise ? new DenoiseStage(plan.denoise, channels, totalSamples) : new CopyStage("denoise"),
    plan.dereverb ? new DereverbStage(plan.dereverb, channels, totalSamples) : new CopyStage("dereverb"),
    new FilterStage(channels, plan.filters),
    plan.monoBelow === null ? new CopyStage("mono-below") : new MonoBelowStage(channels, sampleRate, plan.monoBelow),
    plan.dynamicEq ? new DynamicEqStage(plan.dynamicEq, sampleRate, channels) : new CopyStage("dynamic-eq"),
    plan.eqGain ? new EqStage(plan.eqGain, channels, plan.eqFftSize) : new CopyStage("closed-loop-eq"),
    plan.deEsser ? new DeEsserStage(plan.deEsser, sampleRate, channels) : new CopyStage("de-esser"),
    plan.transient
      ? new TransientStage(plan.transient.settings, channels, plan.transient.scale)
      : new CopyStage("transient"),
    plan.saturation
      ? new SaturationStage(plan.saturation.settings, channels, plan.saturation.scale)
      : new CopyStage("saturation"),
    plan.dynamics13
      ? new CompressorStage(
          plan.dynamics13.settings,
          sampleRate,
          channels,
          plan.dynamics13.scale,
          "multiband-compression",
        )
      : new CopyStage("multiband-compression"),
    plan.dynamics14
      ? new CompressorStage(plan.dynamics14.settings, sampleRate, channels, plan.dynamics14.scale, "upward-compression")
      : new CopyStage("upward-compression"),
    plan.stereo
      ? new StereoWidthStage(plan.stereo.settings, sampleRate, channels, plan.stereo.correlationBefore)
      : new CopyStage("stereo-width"),
    new LoudnessStage(loudnessOps, softClip),
    new PeakStage(softClip, peakOps, plan.envelope),
    new CopyStage("output"),
  ];
}

/**
 * 执行单遍处理。
 *
 * @param input 音频输入
 * @param sampleRate 采样率
 * @param stages 阶段列表
 * @param collectors 收集器
 * @param options 选项
 * @param sink 输出回调；缺省丢弃
 * @returns 阶段峰值统计
 * @throws AudioLensError 中止或阶段错误
 */
export async function runPass(
  input: AudioInput,
  sampleRate: number,
  stages: readonly ChunkStage[],
  collectors: PassCollectors,
  options: PassOptions = {},
  sink?: (channels: Float32Array[]) => void,
): Promise<PassResult> {
  const meta = isAudioSource(input) ? input.meta : { channels: input.length, totalSamples: input[0]?.length ?? 0 };
  const chunkSamples = Math.max(1024, Math.round(options.chunkSamples ?? 96000));
  const totalChunks = Math.max(1, Math.ceil(meta.totalSamples / chunkSamples));
  const stopAfter = Math.min(stages.length - 1, options.stopAfter ?? stages.length - 1);
  const states: Array<StageEmit["state"] | null> = stages.map(() => null);
  const { resume, capture } = options;
  const start = resume?.start ?? 0;
  const track = options.recordPeaks !== false;
  const stagePeaks = collectors.stagePeaks ?? new Map(resume?.pass.stagePeaks);
  const stageInputPeaks = collectors.stageInputPeaks ?? new Map(resume?.pass.stageInputPeaks);
  const firstWarnings = new Map(resume?.pass.firstWarnings);
  let block = 0;
  const warn = (id: string, values: readonly string[]): void => {
    if (!collectors.stageWarnings || !values.length) return;
    if (!firstWarnings.has(id)) firstWarnings.set(id, capture?.length ?? block);
    const existing = collectors.stageWarnings.get(id) ?? [];
    existing.push(...values);
    collectors.stageWarnings.set(id, existing);
  };
  const ctxBase = { sampleRate, channelCount: meta.channels, totalSamples: meta.totalSamples };
  let inputOffset = 0;
  const startedAt = Date.now();
  const announced = new Set<number>();
  const announce = (index: number, moduleId: string): void => {
    if (!options.onStage || announced.has(index)) {
      return;
    }
    announced.add(index);
    options.onStage(index, moduleId);
  };
  const pushThrough = (startIndex: number, chunk: Float32Array[], flushing = false): Float32Array[] => {
    let current = chunk;
    let peak = track ? peakDbOf(chunk) : -120;
    const ctx: StageContext = {
      ...ctxBase,
      inputStartSample: inputOffset,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    for (let index = startIndex; index <= stopAfter; index += 1) {
      const stage = stages[index];
      if (!stage || current.length === 0 || (flushing && !current[0]?.length)) {
        break;
      }
      announce(index, stage.moduleId);
      if (track) recordPeak(stageInputPeaks, stage.moduleId, peak);
      // 仅复用相邻阶段的本块峰值，跨块最大值仍单独累计。
      if (!(stage instanceof CopyStage)) {
        const emit = stage.push(current, ctx, states[index] ?? null);
        states[index] = emit.state;
        warn(stage.moduleId, emit.warnings);
        current = emit.output;
        if (track) peak = peakDbOf(current);
      }
      if (!current[0]?.length) {
        continue;
      }
      if (track) recordPeak(stagePeaks, stage.moduleId, peak);
      if (index === 8 && collectors.eqPower) {
        collectors.eqPower.push(current);
      }
      collect(collectors, index, current);
    }
    return current;
  };
  const count = resume?.blocks.length ?? totalChunks;
  for (let chunkIndex = 0; chunkIndex < count; chunkIndex += 1) {
    if (options.signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    const chunk = resume
      ? resume.blocks[chunkIndex]
      : await readAudioInput(input, chunkIndex * chunkSamples, chunkSamples);
    if (!chunk || (!resume && !chunk[0]?.length)) {
      break;
    }
    const output = pushThrough(start, chunk);
    capture?.push(output);
    block += 1;
    inputOffset += chunk[0]?.length ?? 0;
    if (sink && output.length > 0 && (output[0]?.length ?? 0) > 0) {
      sink(output);
    }
    if (chunkIndex < totalChunks)
      options.onChunk?.({
        chunkIndex,
        totalChunks,
        stageName: stages[stopAfter]?.moduleId ?? "output",
        elapsedMs: Date.now() - startedAt,
      });
  }
  for (let index = start; index <= stopAfter; index += 1) {
    const stage = stages[index];
    if (!stage?.flush) {
      continue;
    }
    announce(index, stage.moduleId);
    const ctx: StageContext = { ...ctxBase, inputStartSample: inputOffset };
    const emit = stage.flush(states[index] ?? null, ctx);
    states[index] = emit.state;
    warn(stage.moduleId, emit.warnings);
    if (!emit.output[0]?.length) continue;
    if (track) recordPeak(stagePeaks, stage.moduleId, peakDbOf(emit.output));
    collect(collectors, index, emit.output);
    const output = pushThrough(index + 1, emit.output, true);
    if (output[0]?.length) {
      capture?.push(output);
      sink?.(output);
    }
  }
  collectors.inputStats?.loudness.finish();
  collectors.loudnessStats?.loudness.finish();
  const warnings = collectors.stageWarnings;
  if (resume && warnings && warnings.size > 1) {
    // 同一块内沿用阶段顺序。延迟阶段首次发出警告的时间可能比下游更晚。
    const ordered = [...warnings].sort(([a], [b]) => (firstWarnings.get(a) ?? 0) - (firstWarnings.get(b) ?? 0));
    warnings.clear();
    for (const [id, values] of ordered) warnings.set(id, values);
  }
  return { stagePeaks, stageInputPeaks, firstWarnings };
}

/**
 * 按阶段索引收集统计。
 *
 * @param collectors 收集器
 * @param index 阶段索引
 * @param output 阶段输出
 */
function collect(collectors: PassCollectors, index: number, output: Float32Array[]): void {
  if (index === 15 && collectors.inputStats) {
    collectors.inputStats.loudness.push(output);
    collectors.inputStats.truePeak.push(output);
  }
  if (index === 16 && collectors.loudnessStats) {
    collectors.loudnessStats.loudness.push(output);
    collectors.loudnessStats.truePeak.push(output);
  }
  if (index === 17 && collectors.peakStats) {
    collectors.peakStats.push(output);
  }
}

/**
 * 计算输出峰值 dB。
 *
 * @param channels 声道
 * @returns 峰值 dBFS
 */
function peakDbOf(channels: readonly Float32Array[]): number {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const absolute = Math.abs(channel[i] ?? 0);
      if (absolute > peak) {
        peak = absolute;
      }
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -120;
}

/**
 * 累计阶段峰值。
 *
 * @param target 目标表
 * @param moduleId 模块 ID
 * @param peak 本块峰值
 */
function recordPeak(target: Map<string, number>, moduleId: string, peak: number): void {
  target.set(moduleId, Math.max(target.get(moduleId) ?? -120, peak));
}

/** 供规划器复用的类型。 */
export type { AutomationPlan, DeclipPlan, DenoisePlan, DereverbPlan, StaticOp, SoftClipSettings, BiquadCoefficients };
