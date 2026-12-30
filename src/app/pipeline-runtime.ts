﻿﻿/** 流水线运行时：导入、测量诊断、处理、流式导出与预览。 */
import { MemoryAudioSource, type AudioSource } from "../core/audio/AudioSource";
import { assessCapacity } from "../core/audio/import-budget";
import { sampleAssetPath, sampleDisplayName, type SampleName } from "../core/audio/samples";
import { StreamingPeakBuilder, type PeakPyramid } from "../core/visual/peaks";
import { diagnose } from "../core/diagnose/index";
import { AudioLensError } from "../core/errors";
import { createDefaultState } from "../core/params/defaults";
import type { ParamState } from "../core/params/types";
import { validateState } from "../core/params/validate";
import { CHAIN_STAGE_COUNTS, type ProcessChain } from "../core/process/chain-profile";
import type { ProcessResult } from "../core/process/types";
import type { MeasurementResult } from "../core/measure/types";
import { buildVerifyReport } from "../core/verify/metrics-diff";
import { decodeAudioFile, describeCapacity, validateAudioFile, type DecodedAudio } from "./audio-decode";
import {
  measureAudio,
  measureSource,
  processAudio,
  ProcessWorkerCache,
  type ProcessFn,
  type ProcessProgress,
} from "./audio-jobs";
import { classifyChange } from "./result-identity";
import { cloneParamState, mergeParamState, numberParam, toPreviewParams } from "./pipeline-params";
import { loadSampleAsset } from "./sample-loader";
import type { ApplyOptions, ApplyResult } from "./pipeline-types";
import { renderStreaming } from "./pipeline-streaming";
import { yieldToMain } from "./yield-main";
import { retire } from "./monitor";
import { createPrepareCommit } from "./pipeline-commit";
import { nextTick } from "vue";
import type { PipelineRuntime, PipelineRuntimeDeps } from "./runtime-types";
export type { PipelineRuntime, PipelineRuntimeDeps } from "./runtime-types";
function objectUrl(blob: Blob): string {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return "";
  }
  return URL.createObjectURL(blob);
}
/* 释放对象 URL。 */
function revoke(url: string | null): void {
  if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    retire(url);
  }
}
/* 无处理结果时的稳定空声道数组：避免每次状态更新生成新身份触发可视化重算。 */
const EMPTY_CHANNELS: readonly Float32Array[] = [];
/* 创建流水线运行时。 */
export function createPipelineRuntime(deps: PipelineRuntimeDeps): PipelineRuntime {
  const processChain: ProcessChain = "product";
  const measureImpl = deps.measure ?? measureAudio;
  const workers = new ProcessWorkerCache();
  let lastRender: { params: ParamState; preview: boolean; result: ProcessResult; blob?: Blob } | null = null;
  const processImpl: ProcessFn =
    deps.process ??
    ((samples, sampleRate, params, options) => {
      const measurement = deps.getState().measurement;
      return processAudio(samples, sampleRate, params, {
        chain: processChain,
        ...(options?.signal ? { signal: options.signal, session: workers, preview: !!options.preview } : {}),
        ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
        ...(measurement ? { metricsBefore: measurement } : {}),
      });
    });
  let originalChannels: Float32Array[] = [];
  let audioSource: AudioSource | null = null;
  let audioMode: "memory" | "streaming" = "memory";
  let originalPeaks: PeakPyramid | null = null;
  let processedPeaks: PeakPyramid | null = null;
  let activeAbort: AbortController | null = null;
  let processToken = 0,
    session = 0;
  function discardResult() {
    lastRender = null;
    const old = deps.getState().processedAudio?.url;
    deps.discard?.();
    processedPeaks = null;
    deps.patch({ processResult: null, verifyReport: null, processedAudio: null });
    if (old) void nextTick(() => revoke(old));
  }
  /*
   * 测量与诊断主流程；调用前必须处于 decoding。
   *
   * @returns 完成 Promise
   */
  const analyze = async (): Promise<void> => {
    const owner = session;
    const audio = deps.getState().audioInfo;
    if (!audio) {
      throw new AudioLensError("DECODE_FAILED", "缺少音频信息");
    }
    deps.moveTo("measuring", "开始测量");
    deps.patch({ progress: { stageName: "测量", completedStages: 0, totalStages: 2 } });
    let measurement: MeasurementResult;
    if (audioMode === "streaming" && audioSource) {
      const builder = new StreamingPeakBuilder(audioSource.meta.channels, audioSource.meta.totalSamples);
      measurement = await measureSource(
        audioSource,
        undefined,
        (processed, total) => {
          if (owner !== session) return;
          const ratio = total > 0 ? processed / total : 0;
          deps.patch({ progress: { stageName: "流式测量", completedStages: ratio, totalStages: 2 } });
        },
        (chunk) => builder.push(chunk),
      );
      if (owner !== session) return;
      originalPeaks = builder.finish(audio.sampleRate);
    } else {
      measurement = await measureImpl(originalChannels, audio.sampleRate);
      if (owner !== session) return;
      originalPeaks = null;
    }
    deps.patch({
      measurement,
      progress: { stageName: "诊断", completedStages: 1, totalStages: 2 },
    });
    deps.moveTo("diagnosing", "测量完成，开始诊断");
    const diagnosis = diagnose(measurement);
    deps.patch({
      diagnosis,
      progress: { stageName: "诊断", completedStages: 2, totalStages: 2 },
    });
    deps.moveTo("ready", "诊断完成");
    deps.patch({ progress: null, error: null });
  };
  /*
   * 校验解码结果并写入当前会话。
   *
   * @param decoded 解码结果
   */
  const acceptDecoded = (decoded: DecodedAudio): void => {
    if (decoded.channels < 1 || decoded.channels > 2) {
      throw new AudioLensError("UNSUPPORTED_FORMAT", `不支持的声道数：${decoded.channels}`);
    }
    audioSource?.dispose();
    const samples = decoded.samples ?? [];
    const mode = decoded.mode ?? "memory";
    const verdict =
      decoded.verdict ??
      assessCapacity({
        totalSamples: decoded.samplesPerChannel,
        channels: decoded.channels,
        sampleRate: decoded.sampleRate,
        fileBytes: null,
        streamingAvailable: false,
      });
    const source = decoded.source ?? new MemoryAudioSource(samples, decoded.sampleRate, deps.getState().fileName ?? "");
    audioSource = source;
    audioMode = mode;
    // 整段模式直接持有解码结果（所有权转移），不再复制；流式模式不驻留整段音频。
    originalChannels = mode === "memory" ? samples : [];
    deps.patch({
      audioInfo: {
        sampleRate: decoded.sampleRate,
        channels: decoded.channels,
        samplesPerChannel: decoded.samplesPerChannel,
        mode,
        longAudio: decoded.longAudio ?? false,
        capacityLabel: describeCapacity(verdict, decoded.sampleRate, decoded.samplesPerChannel),
      },
    });
  };
  /*
   * 清空当前文件相关状态并转移到 decoding。
   *
   * @param stageName 进度阶段名
   */
  const beginLoad = (stageName: string): void => {
    if (deps.getState().stage !== "idle" && deps.getState().stage !== "error" && deps.getState().stage !== "done") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", `当前阶段不能${stageName}`);
    }
    if (deps.getState().stage !== "idle") {
      deps.moveTo("idle", stageName);
    }
    resetSession();
    deps.begin?.();
    deps.moveTo("decoding", stageName);
    deps.patch({
      audioInfo: null,
      measurement: null,
      diagnosis: null,
      params: createDefaultState(),
      processResult: null,
      verifyReport: null,
      resultStale: false,
      processedAudio: null,
      originalAudioUrl: null,
      error: null,
      progress: { stageName: "解码", completedStages: 0, totalStages: 1 },
    });
  };
  const loadMedia = async (fileName: string, input: File | SampleName): Promise<void> => {
    beginLoad(typeof input === "string" ? "加载样片" : "导入新文件");
    const owner = session;
    deps.patch({ fileName });
    try {
      const file = typeof input === "string" ? await loadSampleAsset(sampleAssetPath(input), fileName) : input;
      // 等待样片下载期间用户可能已换片，旧请求不能再创建视频会话。
      if (owner !== session) return;
      validateAudioFile(file);
      const decoded = await (deps.decodeFile ?? decodeAudioFile)(file);
      if (owner !== session) {
        decoded.source?.dispose();
        return;
      }
      acceptDecoded(decoded);
      if (decoded.mode === "streaming" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        deps.patch({ originalAudioUrl: URL.createObjectURL(decoded.playbackFile ?? file) });
      }
      deps.patch({ progress: null });
      await analyze();
    } catch (error) {
      if (owner === session) throw deps.fail(error, "DECODE_FAILED");
    }
  };
  const loadFile = (file: File) => loadMedia(file.name, file);
  const loadSample = (name: SampleName) => loadMedia(sampleDisplayName(name), name);
  const runDiagnosis = async (): Promise<void> => {
    const owner = session;
    if (deps.getState().stage === "done" || deps.getState().stage === "error") {
      discardResult();
      deps.moveTo("idle", "重新诊断");
      deps.patch({ processResult: null, verifyReport: null, resultStale: false });
    }
    if (deps.getState().stage === "idle") {
      if (originalChannels.length === 0 && !audioSource) {
        throw new AudioLensError("DECODE_FAILED", "没有可诊断的音频");
      }
      deps.moveTo("decoding", "使用已加载音频重新诊断");
    }
    if (deps.getState().stage !== "decoding") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", "当前阶段不能重新诊断");
    }
    try {
      await analyze();
    } catch (error) {
      if (owner === session) throw deps.fail(error, "DECODE_FAILED");
    }
  };
  const cancelProcessing = (): void => {
    if (deps.getState().stage !== "processing") return;
    const token = ++processToken;
    const controller = activeAbort;
    activeAbort = null;
    controller?.abort();
    if (token !== processToken) return;
    if (deps.getState().processResult) discardResult();
    deps.patch({ progress: null });
    if (token === processToken && deps.getState().stage === "processing") deps.moveTo("ready", "用户取消处理");
  };
  const applyParams = async (options: ApplyOptions = {}): Promise<ApplyResult> => {
    const { signal, verifyStream } = options;
    const cancelled = { cancelled: true, result: null };
    if (signal?.aborted) return cancelled;
    const current = deps.getState();
    if (current.stage !== "ready" && current.stage !== "done") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", "当前阶段不能执行处理");
    }
    const effectiveState = cloneParamState(options.params ?? current.params);
    const validation = validateState(effectiveState);
    if (!validation.ok) throw new AudioLensError("PARAM_INVALID", validation.message);
    const audio = current.audioInfo;
    const streaming = audioMode === "streaming" && audioSource !== null;
    if (!audio || (!streaming && originalChannels.length === 0)) {
      throw new AudioLensError("DECODE_FAILED", "缺少音频数据");
    }
    const token = ++processToken;
    const stale = () => token !== processToken || signal?.aborted;
    if (options.params) {
      if (deps.commit) deps.commit(effectiveState);
      else deps.patch({ params: effectiveState });
    }
    if (stale()) return cancelled;
    const effectiveParams = options.preview ? toPreviewParams(effectiveState) : effectiveState;
    // 只复用当前仍有效且模式、参数一致的结果，预览不能直接作为正式母带发布。
    const live = deps.getState();
    if (
      lastRender &&
      live.stage === "done" &&
      !live.error &&
      !live.resultStale &&
      live.verifyReport &&
      lastRender.result === live.processResult &&
      lastRender.preview === !!options.preview &&
      !classifyChange(lastRender.params, effectiveParams).changed &&
      (streaming
        ? lastRender.blob?.size && lastRender.blob === live.processedAudio?.blob
        : live.processResult.samples.length === audio.channels &&
          Array.from(live.processResult.samples).every((ch) => ch?.length === audio.samplesPerChannel))
    ) {
      if (streaming && live.processedAudio && verifyStream) {
        const { blob, bitDepth } = live.processedAudio;
        try {
          await verifyStream(live.processResult, blob, bitDepth);
        } catch (error) {
          if (stale()) return cancelled;
          throw error;
        }
        if (stale() || deps.getState() !== live) return cancelled;
      }
      deps.publish?.(!!options.preview);
      return { cancelled: false, result: live.processResult };
    }
    discardResult();
    if (stale()) return cancelled;
    const controller = new AbortController();
    activeAbort = controller;
    const onAbort = () => {
      if (token === processToken) cancelProcessing();
    };
    const onProgress = (progress: ProcessProgress) => {
      if (!stale()) deps.patch({ progress });
    };
    deps.moveTo("processing", options.preview ? "开始预览处理" : "开始处理");
    if (token !== processToken) return cancelled;
    deps.patch({
      resultStale: false,
      error: null,
      progress: { stageName: "准备处理", completedStages: 0, totalStages: CHAIN_STAGE_COUNTS[processChain] },
    });
    try {
      signal?.addEventListener("abort", onAbort, { once: true });
      if (stale()) {
        onAbort();
        return cancelled;
      }
      let result: ProcessResult;
      let blob: Blob | undefined;
      if (audioMode === "streaming" && audioSource) {
        const source = audioSource;
        const measurement = deps.getState().measurement;
        // 分块循环与导出在 Worker 内执行，主线程只接收进度与最终产物。
        const rendered = await renderStreaming(source, audio.sampleRate, effectiveParams, {
          signal: controller.signal,
          chunkSamples: 24000,
          fileName: deps.getState().fileName ?? "audiolens",
          ...(measurement ? { metricsBefore: measurement } : {}),
          onProgress,
        });
        if (stale()) return cancelled;
        result = rendered.result;
        blob = rendered.blob;
        if (verifyStream) await verifyStream(result, blob, rendered.bitDepth);
        if (stale()) return cancelled;
        // 先把对象 URL（大文件约 20ms）与结果渲染拆成两个任务，避免单个长任务超过 50ms。
        const processedUrl = objectUrl(rendered.blob);
        await yieldToMain();
        if (stale()) {
          revoke(processedUrl);
          return cancelled;
        }
        processedPeaks = rendered.peaks;
        deps.patch({
          processResult: result,
          processedAudio: {
            blob: rendered.blob,
            url: processedUrl,
            sampleRate: audio.sampleRate,
            channels: audio.channels,
            totalSamples: audio.samplesPerChannel,
            bitDepth: rendered.bitDepth,
            fileName: rendered.fileName,
          },
        });
      } else {
        result = await processImpl(originalChannels, audio.sampleRate, effectiveParams, {
          signal: controller.signal,
          preview: !!options.preview,
          onProgress,
        });
        if (stale()) return cancelled;
        processedPeaks = null;
        deps.patch({ processResult: result, processedAudio: null });
      }
      if (stale()) return cancelled;
      deps.moveTo("verifying", "处理完成，生成验证报告");
      if (token !== processToken) return cancelled;
      const report = buildVerifyReport(result.metricsBefore, result.metricsAfter, {
        loudnessMode:
          effectiveParams["loudness.enabled"]?.value === false || effectiveParams["loudness.normalize"]?.value === false
            ? "off"
            : effectiveParams["loudness.preserveInput"]?.value
              ? "preserve"
              : "fixed",
        targetLufs: numberParam(effectiveParams, "loudness.targetLufs", -16),
        targetTruePeakDbtp: numberParam(effectiveParams, "loudness.targetTruePeakDbtp", -1),
      });
      deps.patch({ verifyReport: report, progress: null });
      if (token !== processToken) return cancelled;
      deps.moveTo("done", "验证完成");
      if (token !== processToken) return cancelled;
      if (signal?.aborted) {
        discardResult();
        deps.moveTo("ready", "处理已取消");
        return cancelled;
      }
      lastRender = { params: effectiveParams, preview: !!options.preview, result, ...(blob ? { blob } : {}) };
      deps.publish?.(!!options.preview);
      return { cancelled: false, result };
    } catch (error) {
      if (stale()) return cancelled;
      if (error instanceof AudioLensError && error.code === "PROCESS_ABORTED") {
        cancelProcessing();
        return cancelled;
      }
      throw deps.fail(error, "WORKER_ERROR");
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (token === processToken) activeAbort = null;
    }
  };
  const prepareCommit = createPrepareCommit({
    deps,
    processImpl,
    renderStreaming,
    cloneParamState,
    numberParam,
    beginToken: () => ++processToken,
    isCurrentToken: (token) => token === processToken,
    setActiveAbort: (controller) => {
      activeAbort = controller;
    },
    releaseAbort: (token) => {
      if (token === processToken) activeAbort = null;
    },
    setLastRender: (value) => {
      lastRender = value;
    },
    setPeaks: (peaks) => {
      processedPeaks = peaks;
    },
    objectUrl,
    revoke,
    getOriginalChannels: () => originalChannels,
    getAudioSource: () => audioSource,
    getAudioMode: () => audioMode,
    processChain,
  });
  const resetSession = (): void => {
    session++;
    workers.dispose();
    processToken += 1;
    activeAbort?.abort();
    activeAbort = null;
    audioSource?.dispose();
    audioSource = null;
    audioMode = "memory";
    originalChannels = [];
    originalPeaks = null;
    processedPeaks = null;
    const original = deps.getState().originalAudioUrl;
    discardResult();
    if (original) void nextTick(() => revoke(original));
  };
  const mergeParams = (proposal: Record<string, unknown>): ParamState =>
    mergeParamState(deps.getState().params, proposal);
  const previewWithPatch = async (proposal: Record<string, unknown>): Promise<ProcessResult> => {
    const current = deps.getState();
    if (current.stage !== "ready" && current.stage !== "done") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", "当前阶段不能预览参数");
    }
    const audio = current.audioInfo;
    if (!audio) throw new AudioLensError("DECODE_FAILED", "缺少音频数据");
    const merged = mergeParams(proposal);
    const previewParams = toPreviewParams(merged);
    if (audioMode === "streaming" && audioSource) {
      // 长音频预览只处理前 30 秒，避免整段重复渲染。
      const source = audioSource;
      const limit = Math.min(source.meta.totalSamples, audio.sampleRate * 30);
      const rendered = await renderStreaming(source, audio.sampleRate, previewParams, {
        chunkSamples: 24000,
        limitSamples: limit,
      });
      return rendered.result;
    }
    if (originalChannels.length === 0) throw new AudioLensError("DECODE_FAILED", "缺少音频数据");
    return processImpl(originalChannels, audio.sampleRate, previewParams, {});
  };
  return {
    discardResult,
    loadFile,
    loadSample,
    runDiagnosis,
    applyParams,
    prepareCommit,
    previewWithPatch,
    cancelProcessing,
    resetSession,
    getOriginalChannels: () => originalChannels,
    getProcessedChannels: () => deps.getState().processResult?.samples ?? EMPTY_CHANNELS,
    getAudioSource: () => audioSource,
    getOriginalPeaks: () => originalPeaks,
    getProcessedPeaks: () => processedPeaks,
    getOriginalUrl: () => deps.getState().originalAudioUrl,
    getProcessedUrl: () => deps.getState().processedAudio?.url ?? null,
    getProcessedAudio: () => deps.getState().processedAudio,
  };
}
