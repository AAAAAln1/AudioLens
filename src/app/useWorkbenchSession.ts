﻿﻿/**
 * 工作台会话用例：导入、诊断、参数、处理、导出、内置预设与 Agent 宿主适配。
 *
 * 把 App.vue 的编排逻辑集中在此，组件只负责布局、主题与快捷键绑定。
 */
import { computed, ref, watch, type ComputedRef, type Ref, type ShallowRef } from "vue";
import { sampleAssetPath, sampleDisplayName, type SampleName } from "../core/audio/samples";
import { useConfirmation } from "./useConfirmation";
import { AudioLensError } from "../core/errors";
import type { MeasurementResult } from "../core/measure/types";
import type { PresetIntensity } from "../core/params/builtin-presets";
import { createDefaultState } from "../core/params/defaults";
import type { ParamState } from "../core/params/types";
import type { ProcessResult } from "../core/process/types";
import type { UiError } from "../ui/types";
import type { AppView } from "../ui/types";
import type { PipelineState } from "./pipeline-state";
import { usePipeline, type UsePipelineReturn } from "./usePipeline";
import { usePreset, type PresetMeta } from "./usePreset";
import { useBuiltInPreset, type UseBuiltInPresetReturn } from "./useBuiltInPreset";
import { useParamHistory, type UseParamHistoryReturn } from "./useParamHistory";
import { usePresetActions } from "./usePresetActions";
import { useAgentBridge } from "./useAgentBridge";
import { createStudioHost } from "./studio-host";
import type { StudioPreviewService } from "./studio-preview";
import type { CommitExpectation, StudioCommitPort } from "./studio-commit";
import { t } from "../ui/i18n/zh-CN";
import { toUiError } from "./ui-error";
import { fileKind } from "./workspace/types";
import { prewarmVideo } from "./video-jobs";
import { prefetchSampleBundle } from "./sample-loader";
/** 工作台会话 API。 */
export interface WorkbenchSessionApi {
  readonly confirmation: ReturnType<typeof useConfirmation>;
  requestReset(): Promise<void>;
  readonly pipeline: UsePipelineReturn;
  readonly state: ShallowRef<PipelineState>;
  readonly view: Ref<AppView>;
  readonly uiError: Ref<UiError | null>;
  readonly paramEditError: Ref<string | null>;
  readonly selection: Ref<{ startSample: number; endSample: number } | null>;
  readonly workerAvailable: boolean;
  readonly decoding: ComputedRef<boolean>;
  readonly analyzing: ComputedRef<boolean>;
  readonly processing: ComputedRef<boolean>;
  readonly originalChannels: ComputedRef<readonly Float32Array[]>;
  readonly processedChannels: ComputedRef<readonly Float32Array[]>;
  readonly audioTotalSamples: ComputedRef<number>;
  readonly originalPeaks: ComputedRef<import("../core/visual/peaks").PeakPyramid | null>;
  readonly processedPeaks: ComputedRef<import("../core/visual/peaks").PeakPyramid | null>;
  readonly audioUrls: ComputedRef<{
    readonly original: string;
    readonly processed: string | null;
    readonly totalSamples: number;
  } | null>;
  readonly displayError: ComputedRef<UiError | null>;
  readonly paramHistory: UseParamHistoryReturn;
  readonly builtInPreset: UseBuiltInPresetReturn;
  readonly presetIntensity: Ref<PresetIntensity>;
  readonly activePresetId: Ref<string | null>;
  readonly presetResult: ComputedRef<string | null>;
  readonly presets: Ref<readonly PresetMeta[]>;
  /** 加载文件。 */
  handleFile(file: File): Promise<void>;
  /** 加载样片。 */
  handleSample(name: SampleName): Promise<void>;
  /** 导入错误。 */
  handleDropError(error: UiError): void;
  /** 关闭错误。 */
  dismissError(): void;
  /** 进入参数视图。 */
  enterParams(): void;
  /** 更新参数。 */
  updateParam(key: string, value: unknown): void;
  /** 恢复参数默认值。 */
  resetParam(key: string): void;
  resetGroup(keys: string[]): void;
  /** 应用参数并处理。 */
  applyParams(preview: boolean): Promise<void>;
  /** 取消处理。 */
  cancelProcessing(): void;
  /** 重新诊断。 */
  rediagnose(): Promise<void>;
  /** 导出 WAV。 */
  exportWav(): void;
  /** 导出参数 JSON。 */
  exportParams(): void;
  /** 重置会话。 */
  resetSession(): void;
  /** 应用内置预设。 */
  applyBuiltInPreset(id: string, intensity?: PresetIntensity): Promise<void>;
  /** 撤销内置预设。 */
  undoBuiltInPreset(): void;
  /** 刷新 Preset 列表。 */
  refreshPresets(): void;
  /** 保存 Preset。 */
  savePreset(name: string, note: string): Promise<void>;
  /** 导出 Preset。 */
  exportPreset(name: string, note: string): void;
  /** 加载 Preset。 */
  loadPreset(name: string): void;
  /** 删除 Preset。 */
  removePreset(name: string): void;
  /** 导入 Preset 文件。 */
  importPreset(file: File): Promise<void>;
  /** Agent：写入参数并处理。 */
  applyAgentParams(params: ParamState): Promise<ProcessResult>;
  /** Agent：恢复参数并失效结果。 */
  restoreAgentParams(params: ParamState): void;
  /** Agent：当前结果指纹。 */
  getAgentResultFingerprint(): string | null;
  /** 记录可视化选区。 */
  updateSelection(start: number, end: number): void;
  /** Agent：临时预览。 */
  previewAgentPatch(patch: Record<string, unknown>): Promise<{ before: MeasurementResult; after: MeasurementResult }>;
  /** vNext Studio 隔离试听服务。 */
  readonly studioPreview: StudioPreviewService;
  /** vNext 全曲提交端口。 */
  readonly studioCommit: StudioCommitPort;
  /** 当前身份快照（提交令牌绑定）。 */
  getCommitExpectation(): CommitExpectation;
  /** 源身份（与试听服务一致）。 */
  getSourceVersion(): string;
  /** 当前用途（未配置时为 null）。 */
  getPurpose(): string | null;
  /** 本机隔离设备键。 */
  getDeviceKey(): string | null;
  /** 已发布结果是否可导出。 */
  canExportResult(): boolean;
}
/**
 * 创建工作台会话用例。
 *
 * @returns 状态与动作
 */
export function useWorkbenchSession(): WorkbenchSessionApi {
  const confirmation = useConfirmation();
  const pipeline = usePipeline();
  const state = pipeline.state;
  const view = ref<AppView>("import");
  const uiError = ref<UiError | null>(null);
  const paramEditError = ref<string | null>(null);
  const selection = ref<{ startSample: number; endSample: number } | null>(null);
  const workerAvailable = typeof Worker !== "undefined";
  const preset = usePreset({
    getState: () => pipeline.state.value.params,
    setState: (next) => {
      const previous = state.value.params;
      pipeline.setParamState(next);
      if (previous !== state.value.params) paramHistory.record("preset", t("preset.load"), previous);
    },
    getFileName: () => pipeline.state.value.fileName,
  });
  const paramHistory = useParamHistory({
    getParams: () => state.value.params,
    setParams: (next) => pipeline.setParamState(next),
    invalidateResult: (reason) => pipeline.invalidateResult(reason),
  });
  const builtInPreset = useBuiltInPreset({
    getParams: () => state.value.params,
    applyParams: (next) => pipeline.applyParams({ params: next }),
    setParams: (next) => pipeline.setParamState(next),
    invalidateResult: (reason) => pipeline.invalidateResult(reason),
    getVerifyReport: () => state.value.verifyReport,
    isBusy: () => processing.value || decoding.value,
  });
  const presetActions = usePresetActions({
    preset,
    confirmOverwrite: (name) => confirmation.ask({ kind: "overwrite", name }),
    reportError: (error) => {
      uiError.value = toUiError(error);
    },
    clearError: () => {
      uiError.value = null;
    },
  });
  const displayError = computed<UiError | null>(() => {
    const pipelineError = state.value.error;
    if (pipelineError) {
      return { code: pipelineError.code, message: pipelineError.message };
    }
    return uiError.value;
  });
  const decoding = computed<boolean>(() => state.value.stage === "decoding");
  const analyzing = computed<boolean>(() => state.value.stage === "measuring" || state.value.stage === "diagnosing");
  const processing = computed<boolean>(() => state.value.stage === "processing");
  const originalChannels = computed<readonly Float32Array[]>(() =>
    state.value.audioInfo ? pipeline.getOriginalChannels() : [],
  );
  const processedChannels = computed<readonly Float32Array[]>(() => pipeline.getProcessedChannels());
  const audioTotalSamples = computed<number>(() => state.value.audioInfo?.samplesPerChannel ?? 0);
  const originalPeaks = computed(() => (state.value.measurement ? pipeline.getOriginalPeaks() : null));
  const processedPeaks = computed(() => (state.value.processResult ? pipeline.getProcessedPeaks() : null));
  const audioUrls = computed(() => {
    const original = pipeline.getOriginalUrl();
    if (!original) {
      return null;
    }
    return {
      original,
      processed: pipeline.getProcessedUrl(),
      totalSamples: audioTotalSamples.value,
    };
  });
  watch(
    pipeline.identity.sessionId,
    () => {
      selection.value = null;
      paramEditError.value = null;
    },
    { flush: "sync" },
  );
  watch(
    paramEditError,
    (e) => {
      pipeline.identity.draft.value = e !== null;
    },
    { flush: "sync" },
  );
  // 用户取消替换时保留全部历史、授权与播放位置。
  async function replaceAudio(name: string, load: () => Promise<void>) {
    if (state.value.audioInfo || state.value.stage === "decoding") {
      if (!(await confirmation.ask({ kind: "replace", name, previousName: state.value.fileName ?? "" }))) return;
      resetSession();
    }
    if (view.value === "workspace" && fileKind(name) === "video") view.value = "import";
    uiError.value = null;
    builtInPreset.reset();
    paramHistory.clear();
    try {
      await load();
    } catch (error) {
      uiError.value = toUiError(error);
    }
  }
  const handleFile = (file: File) => {
    // 选中视频即开始预热内核，覆盖替换确认与状态准备期间的等待。
    if (fileKind(file.name) === "video") prewarmVideo();
    return replaceAudio(file.name, () => pipeline.loadFile(file));
  };
  const handleSample = (name: SampleName) => {
    // 样片使用预生成的解码资源，点击即预取音频、探测信息、封面与原片，无需加载 FFmpeg 内核。
    prefetchSampleBundle(sampleAssetPath(name));
    return replaceAudio(sampleDisplayName(name), () => pipeline.loadSample(name));
  };
  const handleDropError = (error: UiError): void => {
    uiError.value = error;
  };
  const dismissError = (): void => {
    uiError.value = null;
    pipeline.clearError();
  };
  const enterParams = (): void => {
    view.value = "parameter";
  };
  const updateParam = (key: string, value: unknown): void => {
    try {
      const previous = state.value.params;
      pipeline.updateParam(key, value);
      if (previous !== state.value.params) paramHistory.record("user", `修改 ${key}`, previous);
      paramEditError.value = null;
      uiError.value = null;
    } catch (error) {
      paramEditError.value = error instanceof AudioLensError ? error.message : String(error);
    }
  };
  const resetParam = (key: string): void => {
    try {
      const previous = state.value.params;
      pipeline.resetParam(key);
      if (previous !== state.value.params) paramHistory.record("reset", `恢复默认 ${key}`, previous);
      paramEditError.value = null;
      uiError.value = null;
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  /**
   * 应用参数并处理。
   *
   * @param preview 是否预览
   */
  const applyParams = async (preview: boolean): Promise<void> => {
    uiError.value = null;
    try {
      if (paramEditError.value || pipeline.identity.draft.value || pipeline.identity.editing.value) return;
      if (state.value.stage === "error" && state.value.audioInfo && state.value.diagnosis) {
        await pipeline.runDiagnosis();
        if (state.value.error) return;
      }
      const outcome = await pipeline.applyParams({ preview });
      // 复用结果时状态保持 done，阶段侦听器不会再次触发。
      if (view.value === "parameter" && !outcome.cancelled && outcome.result === state.value.processResult) {
        view.value = "verify";
      }
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  const cancelProcessing = (): void => {
    pipeline.cancelProcessing();
  };
  const rediagnose = async (): Promise<void> => {
    uiError.value = null;
    try {
      await pipeline.runDiagnosis();
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  const exportWav = (): void => {
    try {
      pipeline.exportWav();
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  const exportParams = (): void => {
    try {
      pipeline.exportParams();
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  const resetSession = (): void => {
    confirmation.settle(false);
    studioPreview.invalidate();
    pipeline.reset();
    selection.value = null;
    uiError.value = null;
    paramEditError.value = null;
    builtInPreset.reset();
    paramHistory.clear();
    view.value = "import";
  };
  const applyBuiltInPreset = async (id: string, intensity?: PresetIntensity): Promise<void> => {
    uiError.value = null;
    paramEditError.value = null;
    try {
      const base = state.value.params;
      const task = builtInPreset.apply(id, intensity);
      if (base !== state.value.params) paramHistory.record("preset", t("preset.apply"), base);
      await task;
      if (state.value.stage === "done") view.value = "verify";
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  const undoBuiltInPreset = (): void => {
    try {
      builtInPreset.undo();
    } catch (error) {
      uiError.value = toUiError(error);
    }
  };
  const agent = useAgentBridge({
    pipeline,
    selection,
    recordHistory: (reason) => paramHistory.record("agent", reason),
  });
  const studioHost = createStudioHost({ pipeline, paramHistory, getSelection: () => selection.value });
  const { studioPreview, studioCommit, getCommitExpectation, getSourceVersion, canExportResult } = studioHost;
  watch(pipeline.identity.sessionId, () => studioPreview.invalidate(), { flush: "sync" });
  watch(
    () => state.value.stage,
    (stage) => {
      if (view.value === "workspace") {
        return;
      }
      if (stage === "error" && state.value.audioInfo && state.value.diagnosis) {
        view.value = "parameter";
        return;
      }
      if (stage === "idle" || stage === "error" || stage === "decoding") {
        view.value = "import";
        return;
      }
      if (stage === "measuring" || stage === "diagnosing") {
        view.value = "diagnosis";
        return;
      }
      if (stage === "ready") {
        if (view.value !== "parameter") {
          view.value = "diagnosis";
        }
        return;
      }
      if (stage === "processing") {
        view.value = "parameter";
        return;
      }
      if (stage === "verifying" || stage === "done") {
        view.value = "verify";
      }
    },
  );
  return {
    confirmation,
    async requestReset() {
      if (state.value.audioInfo || decoding.value) {
        if (!(await confirmation.ask({ kind: "reset", name: state.value.fileName ?? "" }))) return;
      }
      resetSession();
    },
    pipeline,
    state,
    view,
    uiError,
    paramEditError,
    selection,
    workerAvailable,
    decoding,
    analyzing,
    processing,
    originalChannels,
    processedChannels,
    audioTotalSamples,
    originalPeaks,
    processedPeaks,
    audioUrls,
    displayError,
    paramHistory,
    builtInPreset,
    presetIntensity: builtInPreset.intensity,
    activePresetId: builtInPreset.activeId,
    presetResult: builtInPreset.resultSummary,
    presets: presetActions.presets,
    handleFile,
    handleSample,
    handleDropError,
    dismissError,
    enterParams,
    updateParam,
    resetParam,
    resetGroup(keys) {
      const old = state.value.params;
      const next = { ...old };
      const defaults = createDefaultState();
      for (const key of keys) {
        const entry = defaults[key];
        if (entry) next[key] = entry;
      }
      try {
        pipeline.setParamState(next);
        if (old !== state.value.params) paramHistory.record("reset", t("ink.reset"), old);
        paramEditError.value = null;
      } catch (e) {
        paramEditError.value = e instanceof Error ? e.message : String(e);
      }
    },
    applyParams,
    cancelProcessing,
    rediagnose,
    exportWav,
    exportParams,
    resetSession,
    applyBuiltInPreset,
    undoBuiltInPreset,
    refreshPresets: presetActions.refreshPresets,
    savePreset: presetActions.savePreset,
    exportPreset: presetActions.exportPreset,
    loadPreset: presetActions.loadPreset,
    removePreset: presetActions.removePreset,
    importPreset: presetActions.importPreset,
    applyAgentParams: agent.applyAgentParams,
    restoreAgentParams: agent.restoreAgentParams,
    getAgentResultFingerprint: agent.getAgentResultFingerprint,
    updateSelection: agent.updateSelection,
    previewAgentPatch: agent.previewAgentPatch,
    studioPreview,
    studioCommit,
    getCommitExpectation,
    getSourceVersion,
    getPurpose: () => null,
    getDeviceKey: () => null,
    canExportResult,
  };
}
