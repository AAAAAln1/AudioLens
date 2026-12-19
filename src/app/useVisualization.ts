/**
 * 可视化编排：峰值、频谱图/分析器（委托 visualization-spectrum）、播放头/选区/缩放/滚动与播放控制。
 *
 * 计算与渲染分离：峰值在主线程计算，STFT 频谱图优先在 Worker 计算；
 * 播放头、选区、缩放与滚动共享同一可视化状态。
 */
import { shallowRef, computed, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from "vue";
import { createMonitorLoad } from "./monitor-load";
import { computePeaks, normalizeVisualError } from "./visual-jobs";
import { TransportController, type TransportSnapshot } from "./transport";
import type { TrackId } from "./player";
import type { PeakPyramid } from "../core/visual/peaks";
import type { SpectrogramData } from "../core/visual/spectrogram";
import {
  computeVisibleRange,
  createVisualizationState,
  normalizeSelection,
  type VisualizationState,
  type VisualizationViewMode,
} from "../core/visual/types";
import { createSpectrumData } from "./visualization-spectrum";
import { createViewportOps } from "./visualization-viewport";
import { BOTH_OVERLAY_MODES, SPECTROGRAM_MODES, WAVEFORM_MODES, type VisualizationInput } from "./visualization-input";
export type { VisualizationInput } from "./visualization-input";
/** 可视化 API。 */
export interface VisualizationApi {
  readonly state: Ref<VisualizationState>;
  readonly transport: Ref<TransportSnapshot>;
  readonly totalSamples: ComputedRef<number>;
  readonly hasProcessed: ComputedRef<boolean>;
  readonly originalPeaks: Ref<PeakPyramid | null>;
  readonly processedPeaks: Ref<PeakPyramid | null>;
  readonly spectrogramOriginal: Ref<SpectrogramData | null>;
  readonly spectrogramProcessed: Ref<SpectrogramData | null>;
  readonly analyzerOriginal: Ref<number[] | null>;
  readonly analyzerProcessed: Ref<number[] | null>;
  readonly visualError: Ref<string | null>;
  readonly follow: Ref<boolean>;
  readonly container: Ref<HTMLDivElement | null>;
  readonly visibleRange: ComputedRef<{ startSample: number; endSample: number }>;
  readonly showWaveform: ComputedRef<boolean>;
  readonly showSpectrogram: ComputedRef<boolean>;
  readonly showSpectrum: ComputedRef<boolean>;
  readonly showBothSpectrograms: ComputedRef<boolean>;
  /** 更新状态字段。 */
  patchState(patch: Partial<VisualizationState>): void;
  /** 设置视图模式。 */
  setViewMode(mode: VisualizationViewMode): void;
  /** 设置选区。 */
  setSelection(start: number, end: number): void;
  /** 定位播放头。 */
  seek(sample: number): void;
  /** 缩放。 */
  zoom(factor: number, anchorRatio?: number): void;
  /** 适配窗口。 */
  fit(): void;
  /** 滚动。 */
  scrollBy(deltaPx: number): void;
  /** 更新频谱设置。 */
  updateSpectrogramSettings(patch: Partial<VisualizationState["spectrogram"]>): void;
  /** 播放。 */
  play(): Promise<void>;
  /** 切换循环（首次使用时加载）。 */
  toggleLoop(): Promise<void>;
  /** 切换 A/B 轨道。 */
  switchTrack(track: TrackId): void;
  readonly controller: TransportController;
}

/**
 * 创建可视化编排。
 *
 * @param input 数据源与回调
 * @returns 可视化 API
 */
export function useVisualization(input: VisualizationInput): VisualizationApi {
  const controller = new TransportController();
  const totalSamples = computed<number>(() => input.getTotalSamples?.() ?? input.getOriginalChannels()[0]?.length ?? 0);
  // 流式模式不驻留处理后声道，但有峰值/媒体 URL 时同样视为存在处理结果。
  const hasProcessed = computed<boolean>(
    () =>
      input.getProcessedChannels().length > 0 ||
      Boolean(input.getProcessedPeaks?.()) ||
      Boolean(input.getAudioUrls?.()?.processed),
  );
  const state = ref<VisualizationState>(createVisualizationState(totalSamples.value));
  const transport = ref<TransportSnapshot>(controller.snapshot);
  const originalPeaks = shallowRef<PeakPyramid | null>(null);
  const processedPeaks = shallowRef<PeakPyramid | null>(null);
  const visualError = ref<string | null>(null);
  const follow = ref(false);
  const container = ref<HTMLDivElement | null>(null);
  const viewportWidth = ref(640);
  const monitor = createMonitorLoad(
    controller,
    () => state.value.playheadSample,
    (e) => {
      visualError.value = normalizeVisualError(e).message;
    },
  );
  let originalIdentity: unknown = null;
  let unsubscribe: (() => void) | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let loadGeneration = 0;
  // 原声峰值只与声道数组身份相关，跨次重载复用，避免完成态重复整段扫描。
  let originalPeakCache: {
    channels: readonly Float32Array[];
    sampleRate: number;
    peaks: PeakPyramid;
  } | null = null;

  const showWaveform = computed<boolean>(() => WAVEFORM_MODES.includes(state.value.viewMode));
  const showSpectrogram = computed<boolean>(() => SPECTROGRAM_MODES.includes(state.value.viewMode));
  const suspended = (): boolean => input.isSuspended?.() === true;
  const showSpectrum = computed<boolean>(() => state.value.viewMode === "spectrum" || state.value.viewMode === "split");
  const showBothSpectrograms = computed<boolean>(
    () => hasProcessed.value && BOTH_OVERLAY_MODES.includes(state.value.overlayMode),
  );
  const visibleRange = computed(() =>
    computeVisibleRange(totalSamples.value, state.value.zoom, state.value.scrollPx, viewportWidth.value),
  );

  const viewport = createViewportOps({
    getState: () => state.value,
    patchState,
    getViewportWidth: () => viewportWidth.value,
    getTotalSamples: () => totalSamples.value,
    getVisibleRange: () => visibleRange.value,
    isFollowing: () => follow.value,
    isPlaying: () => transport.value.playing,
  });

  const spectrum = createSpectrumData({
    getOriginalChannels: input.getOriginalChannels,
    getProcessedChannels: input.getProcessedChannels,
    getSampleRate: input.getSampleRate,
    getSettings: () => state.value.spectrogram,
    getPlayheadSample: () => state.value.playheadSample,
    hasProcessed: () => hasProcessed.value,
    isEnabled: () => showSpectrum.value && !suspended(),
    setError: (message) => {
      visualError.value = message;
    },
    getVisibleRange: () => visibleRange.value,
  });

  function patchState(patch: Partial<VisualizationState>): void {
    state.value = { ...state.value, ...patch };
  }

  function setViewMode(mode: VisualizationViewMode): void {
    patchState({ viewMode: mode });
  }

  function setSelection(start: number, end: number): void {
    const selection = normalizeSelection(start, end, totalSamples.value);
    patchState({ selectionStartSample: selection.startSample, selectionEndSample: selection.endSample });
    input.onSelectionChange(selection.startSample, selection.endSample);
  }

  function seek(sample: number): void {
    const target = Math.max(0, Math.min(totalSamples.value, Math.round(sample)));
    if (monitor.ready()) {
      controller.seek(target);
    }
    patchState({ playheadSample: target });
  }

  function updateSpectrogramSettings(patch: Partial<VisualizationState["spectrogram"]>): void {
    patchState({ spectrogram: { ...state.value.spectrogram, ...patch } });
  }

  async function reloadAudio(token: number): Promise<void> {
    visualError.value = null;
    const total = totalSamples.value;
    if (!hasProcessed.value && state.value.overlayMode === "processed") patchState({ overlayMode: "both" });
    const previous = state.value;
    const original = input.getAudioUrls?.()?.original ?? input.getOriginalChannels();
    processedPeaks.value = null;
    spectrum.clear();
    monitor.replace(
      total > 0
        ? {
            original: input.getOriginalChannels(),
            processed: input.getProcessedChannels(),
            sampleRate: input.getSampleRate(),
            matchGainDb: input.getMatchGainDb(),
            urls: input.getAudioUrls?.() ?? null,
          }
        : null,
    );
    if (originalIdentity !== original)
      state.value = {
        ...createVisualizationState(total),
        viewMode: previous.viewMode,
        channelMode: previous.channelMode,
        overlayMode: previous.overlayMode,
        spectrogram: previous.spectrogram,
      };
    originalIdentity = original;
    if (input.getOriginalChannels().length === 0 && total === 0) {
      originalPeaks.value = null;
      processedPeaks.value = null;
      spectrum.clear();
      return;
    }
    try {
      const provided = input.getOriginalPeaks?.() ?? null;
      const channels = input.getOriginalChannels();
      const sampleRate = input.getSampleRate();
      const cache = originalPeakCache;
      const cached = cache && cache.channels === channels && cache.sampleRate === sampleRate ? cache.peaks : null;
      const peaks = provided ?? cached ?? (channels.length > 0 ? await computePeaks(channels, sampleRate) : null);
      if (peaks && !provided && !cached && channels.length > 0) {
        originalPeakCache = { channels, sampleRate, peaks };
      }
      if (token !== loadGeneration) {
        return;
      }
      originalPeaks.value = peaks;
      const providedProcessed = input.getProcessedPeaks?.() ?? null;
      if (providedProcessed) {
        processedPeaks.value = providedProcessed;
      } else if (hasProcessed.value) {
        const processed = await computePeaks(input.getProcessedChannels(), input.getSampleRate());
        if (token !== loadGeneration) {
          return;
        }
        processedPeaks.value = processed;
      } else {
        processedPeaks.value = null;
      }
    } catch (error) {
      if (token !== loadGeneration) {
        return;
      }
      visualError.value = normalizeVisualError(error).message;
    }
    if (token !== loadGeneration) return;
    transport.value = controller.snapshot;
    // 仅在频谱图可见时计算：波形视图下整段频谱计算与副本分配会带来无谓的长任务。
    if (showSpectrogram.value && !suspended()) {
      await spectrum.reload();
    }
    if (!suspended()) {
      spectrum.scheduleAnalyzer();
    }
  }

  const ensureLoaded = monitor.ensure;

  async function play(): Promise<void> {
    if (!(await ensureLoaded())) {
      return;
    }
    try {
      await controller.play();
      if (!monitor.ready()) controller.pause();
    } catch (error) {
      visualError.value = normalizeVisualError(error).message;
    }
  }

  async function toggleLoop(): Promise<void> {
    if (!(await ensureLoaded())) {
      return;
    }
    controller.toggleLoop(state.value.selectionStartSample, state.value.selectionEndSample);
  }

  function switchTrack(track: TrackId): void {
    if (track === "B" && !hasProcessed.value) return;
    if (monitor.ready()) {
      try {
        controller.switchTrack(track);
      } catch (error) {
        visualError.value = normalizeVisualError(error).message;
      }
    } else
      void ensureLoaded().then((ok) => {
        if (ok && monitor.ready()) controller.switchTrack(track);
      });
  }

  function onGlobalKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      target?.closest?.("[aria-modal=true],button,[role=slider],summary") ||
      document.querySelector("[aria-modal=true],details.tray[open]")
    )
      return;
    const tag = (target?.tagName ?? "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
      return;
    }
    if (event.code === "Space") {
      event.preventDefault();
      if (transport.value.playing) {
        controller.pause();
      } else {
        void play();
      }
      return;
    }
    if (event.key === "Escape" && !suspended() && !document.querySelector("[role=dialog], [role=menu]")) {
      setSelection(0, 0);
    }
  }

  function measure(): void {
    const element = container.value;
    if (!element) {
      return;
    }
    viewportWidth.value = Math.max(
      1,
      element.querySelector(".waveform__stage,.spectrogram__stage")?.clientWidth || element.clientWidth,
    );
  }

  watch(
    [
      input.getOriginalChannels,
      input.getProcessedChannels,
      input.getSampleRate,
      () => input.getOriginalPeaks?.(),
      () => input.getProcessedPeaks?.(),
      () => input.getAudioUrls?.()?.processed,
      () => input.getAudioUrls?.()?.original,
      input.getMatchGainDb,
    ],
    () => {
      loadGeneration += 1;
      void reloadAudio(loadGeneration);
    },
    { immediate: true },
  );

  watch(
    () => state.value.spectrogram,
    () => {
      if (!suspended()) {
        void spectrum.reload();
        spectrum.scheduleAnalyzer();
      }
    },
    { deep: true },
  );

  watch(
    () => [state.value.playheadSample, state.value.viewMode] as const,
    () => (suspended() ? undefined : spectrum.scheduleAnalyzer()),
  );

  watch(
    () => [visibleRange.value.startSample, visibleRange.value.endSample, state.value.viewMode] as const,
    () => {
      if (showSpectrogram.value && !suspended()) {
        spectrum.scheduleViewportReload();
      }
    },
  );

  watch(suspended, (now, was) => {
    if (now) {
      spectrum.clear();
      return;
    }
    if (was) {
      if (showSpectrogram.value) void spectrum.reload();
      spectrum.scheduleAnalyzer(true);
    }
  });
  watch(
    () => transport.value.playing,
    (playing) => {
      if (!playing && !suspended()) spectrum.scheduleAnalyzer(true);
    },
  );
  onMounted(() => {
    measure();
    if (typeof ResizeObserver !== "undefined" && container.value) {
      resizeObserver = new ResizeObserver(() => measure());
      resizeObserver.observe(container.value);
    } else if (typeof window !== "undefined") {
      window.addEventListener("resize", measure);
    }
    unsubscribe = controller.subscribe((snapshot) => {
      if (!monitor.ready()) {
        transport.value = { ...snapshot, loaded: false, playing: false, track: "A" };
        return;
      }
      transport.value = snapshot;
      patchState({ playheadSample: snapshot.positionSample });
      viewport.ensurePlayheadVisible(snapshot.positionSample);
    });
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", onGlobalKeyDown);
    }
  });

  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
    spectrum.dispose();
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", onGlobalKeyDown);
      window.removeEventListener("resize", measure);
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    loadGeneration++;
    void monitor.dispose();
  });

  return {
    state,
    transport,
    totalSamples,
    hasProcessed,
    originalPeaks,
    processedPeaks,
    spectrogramOriginal: spectrum.original,
    spectrogramProcessed: spectrum.processed,
    analyzerOriginal: spectrum.analyzerOriginal,
    analyzerProcessed: spectrum.analyzerProcessed,
    visualError,
    follow,
    container,
    visibleRange,
    showWaveform,
    showSpectrogram,
    showSpectrum,
    showBothSpectrograms,
    patchState,
    setViewMode,
    setSelection,
    seek,
    zoom: viewport.zoom,
    fit: viewport.fit,
    scrollBy: viewport.scrollBy,
    updateSpectrogramSettings,
    play,
    toggleLoop,
    switchTrack,
    controller,
  };
}
