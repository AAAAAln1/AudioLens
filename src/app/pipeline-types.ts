/**
 * 流水线公共类型：依赖注入、意图翻译结果与返回接口。
 */
import type { ComputedRef, ShallowRef } from "vue";
import type { AudioSource } from "../core/audio/AudioSource";
import type { SampleName } from "../core/audio/samples";
import type { PeakPyramid } from "../core/visual/peaks";
import type { DiagnosisReport } from "../core/diagnose/types";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import type { ProcessChain } from "../core/process/chain-profile";
import type { ProcessResult } from "../core/process/types";
import type { DecodedAudio } from "./audio-decode";
import type { MeasureFn, ProcessFn } from "./audio-jobs";
import type { DownloadFn } from "./download";
import type { PipelineState } from "./pipeline-state";

/** 流水线错误。 */
export interface PipelineError {
  /** 错误码。 */
  readonly code: string;
  /** 错误信息。 */
  readonly message: string;
}

/** 意图翻译请求。 */
export interface IntentRequest {
  /** 用户意图原文。 */
  readonly intent: string;
  /** 诊断报告。 */
  readonly diagnosis: DiagnosisReport;
  /** 测量结果。 */
  readonly measurement: MeasurementResult;
  /** 当前参数。 */
  readonly params: ParamState;
}

/** 意图翻译提案条目。 */
export interface IntentProposalEntry {
  /** 提议值。 */
  readonly value: unknown;
  /** 中文理由。 */
  readonly reason: string | null;
}

/** 意图翻译结果。 */
export interface IntentTranslation {
  /** 参数提案。 */
  readonly proposal: Record<string, IntentProposalEntry>;
  /** 警告。 */
  readonly warnings: readonly string[];
  /** 模式。 */
  readonly mode: "llm" | "template";
}

/** 翻译函数类型。 */
export type TranslateFn = (
  request: IntentRequest,
  options?: { readonly signal?: AbortSignal },
) => Promise<IntentTranslation>;

/** 流水线依赖，测试可注入。 */
export interface PipelineDeps {
  /** 文件解码。 */
  readonly decodeFile?: (file: File) => Promise<DecodedAudio>;
  /** 测量。 */
  readonly measure?: MeasureFn;
  /** 处理。 */
  readonly process?: ProcessFn;
  /** 意图翻译。 */
  readonly translate?: TranslateFn;
  /** 下载。 */
  readonly download?: DownloadFn;
}

/** 外部取消信号只作用于本次处理。 */
export interface ApplyOptions {
  readonly preview?: boolean;
  readonly params?: ParamState;
  readonly signal?: AbortSignal;
  /** 发布前校验流式产物，缓存复用也须通过校验。 */
  readonly verifyStream?: (result: ProcessResult, blob: Blob, bitDepth: number) => Promise<void>;
}

/** 处理结果。 */
export interface ApplyResult {
  /** 是否被取消。 */
  readonly cancelled: boolean;
  /** 处理结果；取消或失败时为 null。 */
  readonly result: ProcessResult | null;
}

/** usePipeline 返回值。 */
export interface UsePipelineReturn {
  readonly video: import("./video-session").VideoSession;
  readonly identity: ReturnType<typeof import("./result-identity").createResultIdentity>;
  /** 当前处理链。 */
  readonly chain: ProcessChain;
  /** 状态。 */
  readonly state: ShallowRef<PipelineState>;
  /** 参数校验错误信息；合法时为 null。 */
  readonly paramValidationMessage: ComputedRef<string | null>;
  /** 是否处理中。 */
  readonly isProcessing: ComputedRef<boolean>;
  /** 加载文件。 */
  loadFile(file: File): Promise<void>;
  /** 加载样片。 */
  loadSample(name: SampleName): Promise<void>;
  /** 执行测量与诊断；在 done 后可重新诊断。 */
  runDiagnosis(): Promise<void>;
  /** 翻译意图并写入参数。 */
  translateIntent(text: string): Promise<IntentTranslation>;
  /** 取消正在进行的意图翻译。 */
  cancelTranslation(): void;
  /** 校验并执行处理。 */
  applyParams(options?: ApplyOptions): Promise<ApplyResult>;
  /** 暂存一次已确认的全曲提交（渲染与核验后由调用方原子发布）。 */
  prepareCommit(
    options: ApplyOptions & { readonly params: ParamState },
  ): Promise<import("./runtime-types").PreparedCommit>;
  /** 取消处理并返回 ready。 */
  cancelProcessing(): void;
  /** 清空状态。 */
  reset(): void;
  /** 更新单个参数。 */
  updateParam(key: string, value: unknown): void;
  /** 恢复单个参数默认值。 */
  resetParam(key: string): void;
  /** 整体替换参数状态。 */
  setParamState(next: ParamState): void;
  /** 使当前处理结果失效（撤销后调用），并回到可编辑阶段。 */
  invalidateResult(reason: string): void;
  /** 合并参数补丁并校验；不写入状态。 */
  mergeParams(patch: Record<string, unknown>): ParamState;
  /** 使用参数补丁渲染临时预览；不写入状态。 */
  previewWithPatch(patch: Record<string, unknown>): Promise<ProcessResult>;
  /** 清除错误。 */
  clearError(): void;
  /** 导出 WAV。 */
  exportWav(): void;
  /** 导出参数 JSON。 */
  exportParams(): void;
  /** 获取原始声道（供 A/B 试听）。 */
  getOriginalChannels(): readonly Float32Array[];
  /** 获取处理后声道。 */
  getProcessedChannels(): readonly Float32Array[];
  /** 获取音频来源（流式模式下为非驻留来源）。 */
  getAudioSource(): AudioSource | null;
  /** 获取原声峰值金字塔（流式模式）。 */
  getOriginalPeaks(): PeakPyramid | null;
  /** 获取处理后峰值金字塔（流式模式）。 */
  getProcessedPeaks(): PeakPyramid | null;
  /** 获取原声播放 URL（流式模式）。 */
  getOriginalUrl(): string | null;
  /** 获取处理后播放 URL（流式模式）。 */
  getProcessedUrl(): string | null;
  /** 获取处理后音频 Blob 信息。 */
  getProcessedAudio(): PipelineState["processedAudio"];
}
