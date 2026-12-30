/**
 * 用例编排：导入、诊断、意图翻译、参数处理、验证与导出。
 *
 * UI 只依赖本文件暴露的状态与方法；导入/处理/流式导出由 `pipeline-runtime` 执行。
 */
import { computed, shallowRef } from "vue";
import { AudioLensError, toAudioLensError } from "../core/errors";
import { buildSchemaSummary } from "../core/params/schema/index";
import { resetValue, setValue } from "../core/params/store";
import type { ParamState } from "../core/params/types";
import { validateState } from "../core/params/validate";
import type { ProcessChain } from "../core/process/chain-profile";
import { triggerDownload, type DownloadFn } from "./download";
import { AGENT_CONFIG, agentTelemetry } from "./agent-config";
import { useTranslation } from "./useTranslation";
import { createPipelineState, transition, type PipelineStage, type PipelineState } from "./pipeline-state";
import { classifyChange, createResultIdentity } from "./result-identity";
import { cloneParamState, mergeParamState } from "./pipeline-params";
import { createPipelineExports } from "./pipeline-export";
import { createVideoSession } from "./video-session";
import { createIntentTranslator } from "./pipeline-translate";
import { createPipelineRuntime } from "./pipeline-runtime";
import type { IntentTranslation, PipelineDeps, TranslateFn, UsePipelineReturn } from "./pipeline-types";

export type {
  ApplyResult,
  IntentProposalEntry,
  IntentRequest,
  IntentTranslation,
  PipelineDeps,
  PipelineError,
  TranslateFn,
  UsePipelineReturn,
} from "./pipeline-types";

/**
 * 创建流水线组合式函数。
 *
 * @param deps 可注入依赖
 * @returns 状态与方法
 */
export function usePipeline(deps: PipelineDeps = {}): UsePipelineReturn {
  const state = shallowRef<PipelineState>(createPipelineState());
  const processChain: ProcessChain = "product";
  const translateImpl: TranslateFn =
    deps.translate ??
    (async (request, options) => {
      // 每次翻译读取最新配置，同一次翻译的重试和修复共用快照。
      const translationService = useTranslation(
        AGENT_CONFIG.enabled
          ? { ...AGENT_CONFIG, mode: "llm", onTelemetry: (entry) => agentTelemetry.record(entry) }
          : { mode: "deterministic" },
      );
      const result = await translationService.translate(
        {
          diagnosis: request.diagnosis,
          measurement: request.measurement,
          intent: request.intent,
          schema: buildSchemaSummary(),
          locale: "zh-CN",
        },
        options?.signal,
      );
      return translationService.toProposal(result);
    });
  const downloadImpl: DownloadFn = deps.download ?? triggerDownload;

  const paramValidationMessage = computed<string | null>(() => {
    const result = validateState(state.value.params);
    return result.ok ? null : result.message;
  });
  const isProcessing = computed<boolean>(() => state.value.stage === "processing");

  const identity = createResultIdentity(() => state.value);
  const video = createVideoSession(identity, downloadImpl);
  const exports = createPipelineExports({
    getState: identity.snapshot,
    download: downloadImpl,
    getRenderedAudio: () => identity.snapshot().processedAudio,
  });

  /**
   * 合并状态字段。
   *
   * @param patchValue 字段
   */
  const patch = (patchValue: Partial<PipelineState>): void => {
    state.value = { ...state.value, ...patchValue };
  };

  /**
   * 执行状态转移。
   *
   * @param to 目标阶段
   * @param reason 原因
   */
  const moveTo = (to: PipelineStage, reason: string): void => {
    state.value = transition(state.value, to, reason);
  };

  /**
   * 收敛错误并进入 error 阶段。
   *
   * @param error 异常
   * @param fallbackCode 兜底错误码
   * @returns 收敛后的错误
   */
  const fail = (error: unknown, fallbackCode: "DECODE_FAILED" | "WORKER_ERROR"): AudioLensError => {
    const wrapped = toAudioLensError(error, fallbackCode);
    if (state.value.stage !== "error") {
      moveTo("error", wrapped.message);
    }
    patch({ error: { code: wrapped.code, message: wrapped.message }, progress: null });
    return wrapped;
  };

  /** 原子发布已确认的 Agent 全曲提交：状态、结果、报告与 identity 一次切换。 */
  const publishPrepared = (input: import("./runtime-types").PublishPreparedInput): void => {
    const before = state.value;
    if (before.stage !== "verifying") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", "当前阶段不能发布全曲提交");
    }
    const change = classifyChange(before.params, input.params);
    state.value = {
      ...before,
      stage: "done",
      params: cloneParamState(input.params),
      processResult: input.result,
      processedAudio: input.processedAudio,
      verifyReport: input.verifyReport,
      resultStale: false,
      error: null,
      progress: null,
      transitions: [...before.transitions, { from: "verifying", to: "done", reason: "Agent 全曲提交已发布" }],
    };
    identity.commit(change);
    identity.publish(false);
  };

  const runtime = createPipelineRuntime({
    decodeFile: deps.decodeFile ?? video.decode,
    ...(deps.measure ? { measure: deps.measure } : {}),
    ...(deps.process ? { process: deps.process } : {}),
    getState: () => state.value,
    patch,
    commit: setFromRuntime,
    begin: () => {
      translator.cancel();
      identity.begin();
    },
    discard: identity.discard,
    publish: identity.publish,
    publishPrepared,
    getOwnership: () => `${identity.sessionId.value}/${identity.paramsRevision.value}/${identity.resultId.value}`,
    moveTo,
    fail,
  });

  const translator = createIntentTranslator({
    translate: translateImpl,
    chain: processChain,
    getRevision: () => `${identity.sessionId.value}/${identity.paramsRevision.value}/${state.value.stage}`,
    getState: () => state.value,
    setParams: (next) => setParamState(next),
  });

  const translateIntent = (text: string): Promise<IntentTranslation> => translator.translate(text);

  const cancelTranslation = (): void => {
    translator.cancel();
  };

  const reset = (): void => {
    translator.cancel();
    runtime.resetSession();
    identity.begin();
    state.value = createPipelineState();
  };

  const updateParam = (key: string, value: unknown): void => {
    setParamState(setValue(state.value.params, key, value, "user", null));
  };

  const resetParam = (key: string): void => {
    setParamState(resetValue(state.value.params, key));
  };

  const setParamState = (next: ParamState): void => {
    const validation = validateState(next);
    if (!validation.ok) {
      throw new AudioLensError("PARAM_INVALID", validation.message);
    }
    setFromRuntime(next);
  };
  function setFromRuntime(next: ParamState) {
    const current = state.value;
    const change = classifyChange(current.params, next);
    if (!change.changed) return;
    if (current.stage === "processing") runtime.cancelProcessing();
    if (current.processResult && (change.render || (change.format && current.processedAudio))) {
      invalidateResult("声音设置变更，请重新生成");
    }
    patch({ params: cloneParamState(next) });
    identity.commit(change);
  }

  /**
   * 使当前处理结果失效：清空处理结果与验证报告，标记 stale，并回到可继续编辑的阶段。
   *
   * @param reason 失效原因（写入阶段转移记录）
   */
  const invalidateResult = (reason: string): void => {
    runtime.discardResult();
    patch({ resultStale: true });
    if (state.value.stage === "done") {
      moveTo("ready", reason);
    }
  };

  /**
   * 合并参数补丁并校验，不写入全局状态。
   *
   * @param proposal 参数补丁（键到原始值）
   * @returns 合并后的参数状态
   * @throws AudioLensError 合并后违反交叉约束
   */
  const mergeParams = (proposal: Record<string, unknown>): ParamState => mergeParamState(state.value.params, proposal);

  const clearError = (): void => {
    if (state.value.error) {
      patch({ error: null });
    }
  };

  return {
    identity,
    video,
    chain: processChain,
    state,
    paramValidationMessage,
    isProcessing,
    loadFile: runtime.loadFile,
    loadSample: runtime.loadSample,
    runDiagnosis: runtime.runDiagnosis,
    translateIntent,
    cancelTranslation,
    applyParams: runtime.applyParams,
    prepareCommit: runtime.prepareCommit,
    cancelProcessing: runtime.cancelProcessing,
    reset,
    updateParam,
    resetParam,
    setParamState,
    invalidateResult,
    mergeParams,
    previewWithPatch: runtime.previewWithPatch,
    clearError,
    exportWav: exports.exportWav,
    exportParams: exports.exportParams,
    getOriginalChannels: runtime.getOriginalChannels,
    getProcessedChannels: runtime.getProcessedChannels,
    getAudioSource: runtime.getAudioSource,
    getOriginalPeaks: runtime.getOriginalPeaks,
    getProcessedPeaks: runtime.getProcessedPeaks,
    getOriginalUrl: runtime.getOriginalUrl,
    getProcessedUrl: runtime.getProcessedUrl,
    getProcessedAudio: runtime.getProcessedAudio,
  };
}
