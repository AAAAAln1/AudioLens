/**
 * 暂存全曲提交：渲染、校验并在无 await 发布段原子发布。
 */
import { nextTick } from "vue";
import { verifyStreamOutput } from "../core/agent/direct";
import type { AudioSource } from "../core/audio/AudioSource";
import { AudioLensError, toAudioLensError } from "../core/errors";
import type { ParamState } from "../core/params/types";
import { validateState } from "../core/params/validate";
import type { ProcessChain } from "../core/process/chain-profile";
import { CHAIN_STAGE_COUNTS } from "../core/process/chain-profile";
import type { ProcessResult } from "../core/process/types";
import { validateProcessingResult } from "../core/process/validate";
import { buildVerifyReport } from "../core/verify/metrics-diff";
import type { PeakPyramid } from "../core/visual/peaks";
import type { ProcessFn, ProcessProgress } from "./audio-jobs";
import type { cloneParamState, numberParam } from "./pipeline-params";
import type { PipelineState } from "./pipeline-state";
import type { renderStreaming } from "./pipeline-streaming";
import type { ApplyOptions } from "./pipeline-types";
import type { PipelineRuntimeDeps, PreparedCommit } from "./runtime-types";
import { yieldToMain } from "./yield-main";

export interface PipelineCommitContext {
  readonly deps: PipelineRuntimeDeps;
  readonly processImpl: ProcessFn;
  readonly renderStreaming: typeof renderStreaming;
  readonly cloneParamState: typeof cloneParamState;
  readonly numberParam: typeof numberParam;
  readonly beginToken: () => number;
  readonly isCurrentToken: (token: number) => boolean;
  readonly setActiveAbort: (controller: AbortController | null) => void;
  readonly releaseAbort: (token: number) => void;
  readonly setLastRender: (
    value: { params: ParamState; preview: boolean; result: ProcessResult; blob?: Blob } | null,
  ) => void;
  readonly setPeaks: (peaks: PeakPyramid | null) => void;
  readonly objectUrl: (blob: Blob) => string;
  readonly revoke: (url: string) => void;
  readonly getOriginalChannels: () => readonly Float32Array[];
  readonly getAudioSource: () => AudioSource | null;
  readonly getAudioMode: () => "memory" | "streaming";
  readonly processChain: ProcessChain;
}

export function createPrepareCommit(ctx: PipelineCommitContext) {
  /**
   * 暂存一次已确认的全曲提交：渲染并核验完整新结果，不提前改写参数、不丢弃旧结果。
   *
   * 只有调用方在无 await 的发布段调用 `publish()` 才会一次性切换参数、结果、URL、
   * 验证报告与 identity；失败或取消时保留原可导出结果并释放临时资源。
   */
  return async (options: ApplyOptions & { readonly params: ParamState }): Promise<PreparedCommit> => {
    const { signal } = options;
    const current = ctx.deps.getState();
    if (current.stage !== "ready" && current.stage !== "done") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", "当前阶段不能提交全曲");
    }
    const effectiveState = ctx.cloneParamState(options.params);
    const validation = validateState(effectiveState);
    if (!validation.ok) throw new AudioLensError("PARAM_INVALID", validation.message);
    const audio = current.audioInfo;
    const streaming = ctx.getAudioMode() === "streaming" && ctx.getAudioSource() !== null;
    if (!audio || (!streaming && ctx.getOriginalChannels().length === 0)) {
      throw new AudioLensError("DECODE_FAILED", "缺少音频数据");
    }
    const originalStage = current.stage;
    const ownership = ctx.deps.getOwnership?.() ?? "";
    const paramsRef = current.params;
    const audioRef = current.audioInfo;
    const previousProcessed = current.processedAudio;
    const token = ctx.beginToken();
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    signal?.addEventListener("abort", forwardAbort, { once: true });
    ctx.setActiveAbort(controller);
    const stale = (): boolean => !ctx.isCurrentToken(token) || controller.signal.aborted || signal?.aborted === true;
    let settled = false;
    let stagedUrl: string | null = null;
    let stagedBlob: Blob | undefined;
    const releaseStaged = (): void => {
      if (stagedUrl) {
        ctx.revoke(stagedUrl);
        stagedUrl = null;
      }
    };
    const restoreStage = (): void => {
      if (settled) return;
      settled = true;
      const live = ctx.deps.getState();
      ctx.deps.patch({ progress: null });
      const keepDone = originalStage === "done" && Boolean(live.processResult) && Boolean(live.verifyReport);
      if (live.stage === "verifying") {
        if (originalStage === "done") {
          ctx.deps.moveTo("done", "全曲提交未发布，保留原结果");
        } else if (keepDone) {
          ctx.deps.moveTo("done", "全曲提交未发布");
          ctx.deps.moveTo("ready", "全曲提交未发布，保留原结果");
        } else {
          ctx.deps.moveTo("done", "全曲提交未发布");
          ctx.deps.moveTo("ready", "全曲提交未发布");
        }
        return;
      }
      if (live.stage === "processing") {
        if (keepDone) {
          ctx.deps.moveTo("verifying", "全曲提交未发布，保留原结果");
          ctx.deps.moveTo("done", "全曲提交未发布");
        } else {
          ctx.deps.moveTo("ready", "全曲提交未发布");
        }
      }
    };
    try {
      ctx.deps.moveTo("processing", "开始全曲提交处理");
      ctx.deps.patch({
        error: null,
        progress: { stageName: "准备处理", completedStages: 0, totalStages: CHAIN_STAGE_COUNTS[ctx.processChain] },
      });
      const onProgress = (progress: ProcessProgress): void => {
        if (!stale()) ctx.deps.patch({ progress });
      };
      let result: ProcessResult;
      let processedAudio: PipelineState["processedAudio"] = null;
      let peaks: PeakPyramid | null = null;
      if (streaming && ctx.getAudioSource()) {
        const measurement = ctx.deps.getState().measurement;
        const rendered = await ctx.renderStreaming(ctx.getAudioSource()!, audio.sampleRate, effectiveState, {
          signal: controller.signal,
          chunkSamples: 24000,
          fileName: ctx.deps.getState().fileName ?? "audiolens",
          ...(measurement ? { metricsBefore: measurement } : {}),
          onProgress,
        });
        if (stale()) throw new AudioLensError("PROCESS_ABORTED", "全曲提交已取消");
        result = rendered.result;
        stagedBlob = rendered.blob;
        if (options.verifyStream) await options.verifyStream(result, rendered.blob, rendered.bitDepth);
        else await verifyStreamOutput(result, rendered.blob, rendered.bitDepth);
        if (stale()) throw new AudioLensError("PROCESS_ABORTED", "全曲提交已取消");
        stagedUrl = ctx.objectUrl(rendered.blob);
        await yieldToMain();
        if (stale()) throw new AudioLensError("PROCESS_ABORTED", "全曲提交已取消");
        processedAudio = {
          blob: rendered.blob,
          url: stagedUrl,
          sampleRate: audio.sampleRate,
          channels: audio.channels,
          totalSamples: audio.samplesPerChannel,
          bitDepth: rendered.bitDepth,
          fileName: rendered.fileName,
        };
        peaks = rendered.peaks;
      } else {
        result = await ctx.processImpl(ctx.getOriginalChannels(), audio.sampleRate, effectiveState, {
          signal: controller.signal,
          preview: false,
          onProgress,
        });
      }
      if (stale()) throw new AudioLensError("PROCESS_ABORTED", "全曲提交已取消");
      if (
        result?.sampleRate !== audio.sampleRate ||
        result.metricsAfter?.channels !== audio.channels ||
        result.metricsAfter?.samplesPerChannel !== audio.samplesPerChannel ||
        result.metricsAfter?.sampleRate !== audio.sampleRate
      ) {
        throw new AudioLensError("PROCESS_OUTPUT_INVALID", "全曲输出与音源不匹配");
      }
      if (streaming) {
        if (result.samples.length !== 0) throw new AudioLensError("PROCESS_OUTPUT_INVALID", "流式产物格式无效");
      } else {
        if (
          !Array.isArray(result.samples) ||
          result.samples.length !== audio.channels ||
          !Array.from(result.samples).every(
            (channel) => channel instanceof Float32Array && channel.length === audio.samplesPerChannel,
          )
        ) {
          throw new AudioLensError("PROCESS_OUTPUT_INVALID", "全曲输出声道或长度无效");
        }
        validateProcessingResult(result.samples, audio.samplesPerChannel);
      }
      if (!Number.isFinite(result.metricsAfter.lufs) || !Number.isFinite(result.metricsAfter.truePeakDbtp)) {
        throw new AudioLensError("PROCESS_OUTPUT_INVALID", "全曲复测数据无效");
      }
      ctx.deps.moveTo("verifying", "全曲复测完成，生成验证报告");
      const report = buildVerifyReport(result.metricsBefore, result.metricsAfter, {
        loudnessMode:
          effectiveState["loudness.enabled"]?.value === false || effectiveState["loudness.normalize"]?.value === false
            ? "off"
            : effectiveState["loudness.preserveInput"]?.value
              ? "preserve"
              : "fixed",
        targetLufs: ctx.numberParam(effectiveState, "loudness.targetLufs", -16),
        targetTruePeakDbtp: ctx.numberParam(effectiveState, "loudness.targetTruePeakDbtp", -1),
      });
      if (stale()) throw new AudioLensError("PROCESS_ABORTED", "全曲提交已取消");
      let cancelled = false;
      return {
        result,
        processedAudio,
        report,
        params: effectiveState,
        publish(): boolean {
          if (cancelled || settled || stale() || !ctx.deps.publishPrepared) return false;
          const live = ctx.deps.getState();
          if (
            live.stage !== "verifying" ||
            live.audioInfo !== audioRef ||
            live.params !== paramsRef ||
            (ctx.deps.getOwnership?.() ?? "") !== ownership
          ) {
            return false;
          }
          settled = true;
          ctx.deps.publishPrepared({ params: effectiveState, result, processedAudio, verifyReport: report });
          ctx.setLastRender({
            params: effectiveState,
            preview: false,
            result,
            ...(stagedBlob ? { blob: stagedBlob } : {}),
          });
          ctx.setPeaks(peaks);
          const oldUrl = previousProcessed?.url ?? null;
          if (oldUrl && oldUrl !== processedAudio?.url) void nextTick(() => ctx.revoke(oldUrl));
          return true;
        },
        cancel(): void {
          if (settled) return;
          cancelled = true;
          controller.abort();
          releaseStaged();
          restoreStage();
        },
      };
    } catch (error) {
      releaseStaged();
      restoreStage();
      if (error instanceof AudioLensError && error.code === "PROCESS_ABORTED") throw error;
      if (signal?.aborted) throw new AudioLensError("PROCESS_ABORTED", "全曲提交已取消");
      throw toAudioLensError(error, "WORKER_ERROR");
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      ctx.releaseAbort(token);
    }
  };
}
