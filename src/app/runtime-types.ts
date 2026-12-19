import type { AudioSource } from "../core/audio/AudioSource";
import type { SampleName } from "../core/audio/samples";
import type { PeakPyramid } from "../core/visual/peaks";
import type { AudioLensError } from "../core/errors";
import type { ParamState } from "../core/params/types";
import type { ProcessResult } from "../core/process/types";
import type { DecodedAudio } from "./audio-decode";
import type { MeasureFn, ProcessFn } from "./audio-jobs";
import type { PipelineState, PipelineStage } from "./pipeline-state";
import type { ApplyOptions, ApplyResult } from "./pipeline-types";
/** 运行时依赖。 */
export interface PipelineRuntimeDeps {
  readonly commit?: (next: ParamState) => void;
  readonly begin?: () => void;
  readonly discard?: () => void;
  readonly publish?: (preview: boolean) => void;
  /** 文件解码覆盖（测试注入）。 */
  readonly decodeFile?: (file: File) => Promise<DecodedAudio>;
  /** 测量覆盖（测试注入）。 */
  readonly measure?: MeasureFn;
  /** 处理覆盖（测试注入）。 */
  readonly process?: ProcessFn;
  /** 读取状态。 */
  readonly getState: () => PipelineState;
  /** 合并状态字段。 */
  readonly patch: (patchValue: Partial<PipelineState>) => void;
  /** 执行阶段转移。 */
  readonly moveTo: (to: PipelineStage, reason: string) => void;
  /** 收敛错误并进入 error 阶段。 */
  readonly fail: (error: unknown, fallbackCode: "DECODE_FAILED" | "WORKER_ERROR") => AudioLensError;
}

/** 流水线运行时。 */
export interface PipelineRuntime {
  discardResult(): void;
  /** 加载文件。 */
  loadFile(file: File): Promise<void>;
  /** 加载样片。 */
  loadSample(name: SampleName): Promise<void>;
  /** 重新测量与诊断。 */
  runDiagnosis(): Promise<void>;
  /** 执行处理。 */
  applyParams(options?: ApplyOptions): Promise<ApplyResult>;
  /** 使用参数补丁渲染临时预览。 */
  previewWithPatch(proposal: Record<string, unknown>): Promise<ProcessResult>;
  /** 取消处理。 */
  cancelProcessing(): void;
  /** 释放会话资源（不重置参数与状态字段）。 */
  resetSession(): void;
  /** 原始声道（流式模式为空）。 */
  getOriginalChannels(): readonly Float32Array[];
  /** 处理后声道（流式模式为空，使用 processedAudio）。 */
  getProcessedChannels(): readonly Float32Array[];
  /** 音频来源。 */
  getAudioSource(): AudioSource | null;
  /** 原声峰值金字塔。 */
  getOriginalPeaks(): PeakPyramid | null;
  /** 处理后峰值金字塔。 */
  getProcessedPeaks(): PeakPyramid | null;
  /** 原声 URL。 */
  getOriginalUrl(): string | null;
  /** 处理后 URL。 */
  getProcessedUrl(): string | null;
  /** 处理后音频 Blob 信息。 */
  getProcessedAudio(): PipelineState["processedAudio"];
}
