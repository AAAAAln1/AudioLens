/**
 * 流水线状态机。
 *
 * 阶段与允许转移严格对应开发计划 9.2.7；每次转移记录 from/to/reason。
 */
import type { DiagnosisReport } from "../core/diagnose/types";
import { AudioLensError } from "../core/errors";
import type { MeasurementResult } from "../core/measure/types";
import { createDefaultState } from "../core/params/defaults";
import type { ParamState } from "../core/params/types";
import type { ProcessResult } from "../core/process/types";
import type { VerifyReport } from "../core/verify/types";

/** 全部流水线阶段。 */
export const PIPELINE_STAGES = [
  "idle",
  "decoding",
  "measuring",
  "diagnosing",
  "ready",
  "processing",
  "verifying",
  "done",
  "error",
] as const;

/** 流水线阶段类型。 */
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

/** 一条状态转移记录。 */
export interface PipelineTransition {
  /** 来源阶段。 */
  readonly from: PipelineStage;
  /** 目标阶段。 */
  readonly to: PipelineStage;
  /** 转移原因。 */
  readonly reason: string;
}

/** 阶段进度。 */
export interface PipelineProgress {
  /** 阶段名。 */
  readonly stageName: string;
  /** 已完成阶段数。 */
  readonly completedStages: number;
  /** 总阶段数。 */
  readonly totalStages: number;
}

/** 流水线状态。 */
export interface PipelineState {
  /** 当前阶段。 */
  readonly stage: PipelineStage;
  /** 文件名。 */
  readonly fileName: string | null;
  /** 音频信息。 */
  readonly audioInfo: {
    readonly sampleRate: number;
    readonly channels: number;
    readonly samplesPerChannel: number;
    /** 导入模式；旧调用方缺省视为整段驻留。 */
    readonly mode?: "memory" | "streaming";
    /** 是否长音频（超过提示阈值）。 */
    readonly longAudio?: boolean;
    /** 容量摘要文本。 */
    readonly capacityLabel?: string;
  } | null;
  /** 测量结果。 */
  readonly measurement: MeasurementResult | null;
  /** 诊断报告。 */
  readonly diagnosis: DiagnosisReport | null;
  /** 参数状态。 */
  readonly params: ParamState;
  /** 处理结果。 */
  readonly processResult: ProcessResult | null;
  /** 验证报告。 */
  readonly verifyReport: VerifyReport | null;
  /** 处理结果是否已失效（撤销后需重新处理）。 */
  readonly resultStale: boolean;
  /** 流式模式下的处理后音频（Blob）与访问 URL。 */
  readonly processedAudio: {
    readonly blob: Blob;
    readonly url: string;
    readonly sampleRate: number;
    readonly channels: number;
    readonly totalSamples: number;
    readonly bitDepth: 16 | 24 | 32;
    readonly fileName: string;
  } | null;
  /** 流式模式下的原声访问 URL。 */
  readonly originalAudioUrl: string | null;
  /** 错误。 */
  readonly error: { readonly code: string; readonly message: string } | null;
  /** 进度。 */
  readonly progress: PipelineProgress | null;
  /** 转移记录。 */
  readonly transitions: readonly PipelineTransition[];
}

/** 允许的状态转移表。 */
const ALLOWED_TRANSITIONS: Record<PipelineStage, readonly PipelineStage[]> = {
  idle: ["decoding", "error"],
  decoding: ["measuring", "error"],
  measuring: ["diagnosing", "error"],
  diagnosing: ["ready", "error"],
  ready: ["processing", "error"],
  processing: ["verifying", "ready", "error"],
  verifying: ["done", "error"],
  done: ["idle", "ready", "processing", "error"],
  error: ["idle", "error"],
};

/**
 * 创建初始状态。
 *
 * @param params 初始参数状态，默认全部默认值
 * @returns 初始流水线状态
 */
export function createPipelineState(params: ParamState = createDefaultState()): PipelineState {
  return {
    stage: "idle",
    fileName: null,
    audioInfo: null,
    measurement: null,
    diagnosis: null,
    params,
    processResult: null,
    verifyReport: null,
    resultStale: false,
    processedAudio: null,
    originalAudioUrl: null,
    error: null,
    progress: null,
    transitions: [],
  };
}

/**
 * 判断转移是否允许。
 *
 * @param from 来源阶段
 * @param to 目标阶段
 * @returns 是否允许
 */
export function canTransition(from: PipelineStage, to: PipelineStage): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * 执行状态转移，返回新状态。
 *
 * @param state 旧状态
 * @param to 目标阶段
 * @param reason 转移原因
 * @returns 新状态
 * @throws AudioLensError 非法转移
 */
export function transition(state: PipelineState, to: PipelineStage, reason: string): PipelineState {
  if (!canTransition(state.stage, to)) {
    throw new AudioLensError("PIPELINE_INVALID_TRANSITION", `非法状态转移：${state.stage} -> ${to}`);
  }
  return {
    ...state,
    stage: to,
    transitions: [...state.transitions, { from: state.stage, to, reason }],
  };
}
