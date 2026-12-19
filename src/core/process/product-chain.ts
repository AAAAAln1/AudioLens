/**
 * 产品处理链（Phase 13）：19 个固定阶段，禁止调整顺序。
 *
 * 实现为两遍式流式管线：规划遍统计全曲需求（EQ 功率谱、响度、真峰值、
 * 峰值限制），渲染遍按块应用静态操作。分块与整段共用同一实现，
 * 因此块大小不影响结果。
 */
import { AudioLensError } from "../errors";
import { measure } from "../measure/index";
import { measureAudioSource } from "../measure/streaming";
import { StreamingMeasurement } from "../measure/streaming";
import type { MeasurementResult } from "../measure/types";
import { MODULE_REGISTRY } from "../modules/registry";
import type { SectionMeasurement } from "../measure/sections";
import type { ParamState } from "../params/types";
import { validateState } from "../params/validate";
import type { AutomationState } from "./automation";
import { computeFingerprint } from "./chain";
import { buildStages, runPass, type PassOptions } from "./product-pass";
import { planProduct } from "./product-plan";
import type { LevelReplay } from "./level-replay";
import type { ProcessResult, ProcessStageCallback, ProcessStageTrace, StageMetrics } from "./types";
import type { AudioInput } from "../audio/AudioSource";
import { isAudioSource } from "../audio/AudioSource";
import { validateProcessingResult } from "./validate";

/** 产品链阶段名称：由模块注册表按 stage 排序生成（唯一事实源）。 */
export const PRODUCT_STAGE_NAMES: readonly string[] = [...MODULE_REGISTRY]
  .sort((a, b) => a.stage - b.stage)
  .map((module) => module.name);

/** 产品链选项。 */
export interface ProductChainOptions {
  /** 独占 Worker 的连续调参缓存。 */
  readonly replay?: LevelReplay;
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 阶段回调。 */
  readonly onStage?: ProcessStageCallback;
  /** 分块进度回调。 */
  readonly onChunk?: (info: {
    readonly chunkIndex: number;
    readonly totalChunks: number;
    readonly stageName: string;
    readonly elapsedMs: number;
  }) => void;
  /** 分段结果（自动化使用）。 */
  readonly sections?: readonly SectionMeasurement[];
  /** 自动化状态。 */
  readonly automation?: AutomationState;
  /** 参考曲档案。 */
  readonly reference?: import("./reference-match").ReferenceProfile;
  /** 复用已完成的处理前测量；采样率与长度必须一致。 */
  readonly metricsBefore?: MeasurementResult;
  /** 块采样数；缺省取 config/limits.json 的 chunkSamples。 */
  readonly chunkSamples?: number;
  /** 渲染输出回调；提供时不收集整段结果（流式导出）。 */
  readonly onOutput?: (channels: Float32Array[]) => void;
}

/**
 * 计算处理前测量。
 *
 * @param input 音频输入
 * @param sampleRate 采样率
 * @param cached 缓存
 * @returns 测量结果
 * @throws AudioLensError 测量失败
 */
async function ensureMetricsBefore(
  input: AudioInput,
  sampleRate: number,
  cached: MeasurementResult | undefined,
): Promise<MeasurementResult> {
  const total = isAudioSource(input) ? input.meta.totalSamples : (input[0]?.length ?? 0);
  if (cached && cached.sampleRate === sampleRate && cached.samplesPerChannel === total) {
    return cached;
  }
  if (isAudioSource(input)) {
    return measureAudioSource(input);
  }
  return measure(input, sampleRate);
}

/**
 * 收敛可能重跑同一阶段，向宿主只报告首次进入和一遍分块进度。
 */
function renderProgress(options: ProductChainOptions): Pick<PassOptions, "onStage" | "onChunk"> {
  if (!options.onStage && !options.onChunk) return {};
  const totalStages = PRODUCT_STAGE_NAMES.length;
  const reported = new Set<number>();
  return {
    onStage(index) {
      if (reported.has(index)) return;
      reported.add(index);
      options.onStage?.({ stageName: PRODUCT_STAGE_NAMES[index] ?? "输出", completedStages: index, totalStages });
    },
    onChunk(info) {
      options.onChunk?.(info);
      if (info.totalChunks > 1) {
        options.onStage?.({
          ...info,
          stageName: "分块处理",
          completedStages: Math.min(totalStages, Math.floor(((info.chunkIndex + 1) / info.totalChunks) * totalStages)),
          totalStages,
        });
      }
    },
  };
}

/**
 * 构造阶段轨迹。
 *
 * @param peaks 阶段输出峰值
 * @param inputPeaks 阶段输入峰值
 * @param warnings 阶段警告
 * @param metricsBefore 处理前测量
 * @param metricsAfter 处理后测量
 * @returns 轨迹
 */
function buildTraces(
  peaks: Map<string, number>,
  inputPeaks: Map<string, number>,
  warnings: Map<string, string[]>,
  metricsBefore: MeasurementResult,
  metricsAfter: MeasurementResult,
): ProcessStageTrace[] {
  const registry = [...MODULE_REGISTRY].sort((a, b) => a.stage - b.stage);
  const traces: ProcessStageTrace[] = [];
  let previous: StageMetrics = {
    peakDb: metricsBefore.peakDb,
    lufs: metricsBefore.lufs,
    truePeakDbtp: metricsBefore.truePeakDbtp,
  };
  for (let index = 0; index < registry.length; index += 1) {
    const module = registry[index];
    if (!module) {
      continue;
    }
    const outputPeak = peaks.get(module.id) ?? previous.peakDb;
    const inputPeak = inputPeaks.get(module.id) ?? previous.peakDb;
    const isLast = index === registry.length - 1;
    const next: StageMetrics = {
      peakDb: outputPeak,
      lufs: isLast ? metricsAfter.lufs : previous.lufs,
      truePeakDbtp: isLast ? metricsAfter.truePeakDbtp : previous.truePeakDbtp,
    };
    traces.push({
      name: module.name,
      inputPeakDb: inputPeak,
      outputPeakDb: outputPeak,
      inputLufs: previous.lufs,
      outputLufs: next.lufs,
      inputTruePeakDbtp: previous.truePeakDbtp,
      outputTruePeakDbtp: next.truePeakDbtp,
      warnings: warnings.get(module.id) ?? [],
    });
    previous = next;
  }
  return traces;
}

/**
 * 执行产品处理链。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param params 参数状态
 * @param options 选项
 * @returns 处理结果
 * @throws AudioLensError 参数非法、中止或输出非法
 */
export async function processProduct(
  input: AudioInput,
  sampleRate: number,
  params: ParamState,
  options: ProductChainOptions = {},
): Promise<ProcessResult> {
  const validation = validateState(params);
  if (!validation.ok) {
    throw new AudioLensError("PARAM_INVALID", validation.message);
  }
  const meta = isAudioSource(input) ? input.meta : { channels: input.length, totalSamples: input[0]?.length ?? 0 };
  if (meta.channels < 1 || meta.channels > 2) {
    throw new AudioLensError("PARAM_INVALID", `声道数非法：${meta.channels}`);
  }
  if (!isAudioSource(input) && input.some((channel) => channel.length !== meta.totalSamples)) {
    throw new AudioLensError("PARAM_INVALID", "声道长度不一致");
  }
  const channels = meta.channels;
  const length = meta.totalSamples;
  const metricsBefore = await ensureMetricsBefore(input, sampleRate, options.metricsBefore);
  const stageWarnings = new Map<string, string[]>();
  const progress = renderProgress(options);
  const passOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.chunkSamples ? { chunkSamples: options.chunkSamples } : {}),
  };
  const planned = await planProduct({
    input,
    sampleRate,
    params,
    metricsBefore,
    ...(options.sections ? { sections: options.sections } : {}),
    ...(options.automation ? { automation: options.automation } : {}),
    ...(options.reference ? { reference: options.reference } : {}),
    ...passOptions,
    ...(options.replay && !options.onOutput ? { replay: options.replay } : {}),
    ...(!options.onOutput ? { collectOutput: true, stageWarnings, renderProgress: progress } : {}),
  });
  const plan = planned.plan;
  const pass = planned.finalPass;
  const output = planned.rendered;
  let metricsAfter: MeasurementResult;
  if (output) {
    validateProcessingResult(output, length);
    metricsAfter = measure(output, sampleRate);
  } else {
    // 流式输出仅在收敛后发送，避免向外部写入中间结果。
    const measurement = new StreamingMeasurement(sampleRate, channels, length);
    await runPass(
      input,
      sampleRate,
      buildStages(plan, params, sampleRate, channels, length),
      { stageWarnings },
      { ...passOptions, ...progress, recordPeaks: false },
      (chunk) => {
        measurement.push(chunk);
        options.onOutput?.(chunk);
      },
    );
    metricsAfter = measurement.finish();
  }
  const warnings = planned.warnings;
  const mergedWarnings = new Map<string, string[]>();
  for (const [moduleId, values] of stageWarnings) {
    mergedWarnings.set(moduleId, Array.from(new Set(values)));
  }
  if (plan.warnings.length > 0) {
    const registry = [...MODULE_REGISTRY].sort((a, b) => a.stage - b.stage);
    const eqModule = registry[9]?.id ?? "closed-loop-eq";
    const loudness = registry[16]?.id ?? "loudness";
    const peak = registry[17]?.id ?? "soft-clip-peak";
    for (const warning of plan.warnings) {
      if (warning.startsWith("REFERENCE")) {
        mergedWarnings.set(eqModule, Array.from(new Set([...(mergedWarnings.get(eqModule) ?? []), warning])));
      } else if (warning.startsWith("LOUDNESS") || warning === "PEAK_TARGET_NOT_REACHED") {
        mergedWarnings.set(loudness, Array.from(new Set([...(mergedWarnings.get(loudness) ?? []), warning])));
      } else if (warning.startsWith("PEAK")) {
        mergedWarnings.set(peak, Array.from(new Set([...(mergedWarnings.get(peak) ?? []), warning])));
      } else {
        mergedWarnings.set(loudness, Array.from(new Set([...(mergedWarnings.get(loudness) ?? []), warning])));
      }
    }
  }
  const allWarnings = new Set<string>(warnings);
  for (const values of mergedWarnings.values()) {
    for (const warning of values) {
      allWarnings.add(warning);
    }
  }
  const result: ProcessResult = {
    samples: output ?? [],
    sampleRate,
    stages: buildTraces(pass.stagePeaks, pass.stageInputPeaks, mergedWarnings, metricsBefore, metricsAfter),
    metricsBefore,
    metricsAfter,
    warnings: Array.from(allWarnings),
    deterministicFingerprint: computeFingerprint(output ?? []),
  };
  return result;
}
