/**
 * 频谱数据计算：STFT 频谱图与播放头处频谱分析器（Worker 优先，代际防抖）。
 */
import { ref, type Ref } from "vue";
import limits from "../../config/limits.json";
import { SpectrogramCache, spectrogramKey } from "../core/visual/spectrogram-cache";
import type { SpectrogramData } from "../core/visual/spectrogram";
import type { VisualizationState } from "../core/visual/types";
import { analyzeSpectrumAsync, computeSpectrogramAsync, normalizeVisualError } from "./visual-jobs";

/** 频谱计算依赖。 */
export interface SpectrumInput {
  /** 原始声道。 */
  getOriginalChannels(): readonly Float32Array[];
  /** 处理后声道。 */
  getProcessedChannels(): readonly Float32Array[];
  /** 采样率。 */
  getSampleRate(): number;
  /** 当前频谱设置。 */
  getSettings(): VisualizationState["spectrogram"];
  /** 当前播放头采样。 */
  getPlayheadSample(): number;
  /** 是否存在处理结果。 */
  hasProcessed(): boolean;
  /** 是否显示频谱分析器。 */
  isEnabled(): boolean;
  /** 写入错误信息。 */
  setError(message: string | null): void;
  /** 当前可见采样区间（提供时按视口计算频谱图）。 */
  getVisibleRange?(): { readonly startSample: number; readonly endSample: number };
}

/** 频谱计算 API。 */
export interface SpectrumData {
  /** 原始频谱图。 */
  readonly original: Ref<SpectrogramData | null>;
  /** 处理后频谱图。 */
  readonly processed: Ref<SpectrogramData | null>;
  /** 原始频谱分析。 */
  readonly analyzerOriginal: Ref<number[] | null>;
  /** 处理后频谱分析。 */
  readonly analyzerProcessed: Ref<number[] | null>;
  /** 重新计算频谱图（内部递增代际）。 */
  reload(): Promise<void>;
  /** 视口变化后的去抖重算。 */
  scheduleViewportReload(): void;
  /** 调度频谱分析（节流 200ms）。 */
  scheduleAnalyzer(immediate?: boolean): void;
  /** 清空频谱图（无音频时）。 */
  clear(): void;
  /** 释放定时器。 */
  dispose(): void;
}

/**
 * 创建频谱数据计算器。
 *
 * @param input 依赖
 * @returns 频谱数据 API
 */
export function createSpectrumData(input: SpectrumInput): SpectrumData {
  const original = ref<SpectrogramData | null>(null);
  const processed = ref<SpectrogramData | null>(null);
  const analyzerOriginal = ref<number[] | null>(null);
  const analyzerProcessed = ref<number[] | null>(null);
  const cache = new SpectrogramCache(limits.visualCacheChunks);
  let spectrogramGeneration = 0;
  let analyzerGeneration = 0;
  let analyzerTimer: ReturnType<typeof setTimeout> | null = null;
  let viewportTimer: ReturnType<typeof setTimeout> | null = null;

  const recompute = async (token: number): Promise<void> => {
    if (input.getOriginalChannels().length === 0) {
      original.value = null;
      processed.value = null;
      cache.clear();
      return;
    }
    const settings = input.getSettings();
    const view = input.getVisibleRange?.() ?? null;
    const options = {
      fftSize: settings.fftSize,
      hopSize: settings.hopSize,
      minDb: settings.minDb,
      maxDb: settings.maxDb,
      ...(view ? { startSample: view.startSample, endSample: view.endSample, maxFrames: 2048 } : {}),
    };
    const startSample = view?.startSample ?? 0;
    const endSample = view?.endSample ?? input.getOriginalChannels()[0]?.length ?? 0;
    const keyFor = (track: string): string =>
      spectrogramKey({
        track,
        fftSize: settings.fftSize,
        hopSize: settings.hopSize,
        startSample,
        endSample,
        minDb: settings.minDb,
        maxDb: settings.maxDb,
      });
    try {
      const originalKey = keyFor("original");
      const cachedOriginal = cache.get(originalKey);
      if (cachedOriginal) {
        original.value = cachedOriginal;
      } else {
        const nextOriginal = await computeSpectrogramAsync(input.getOriginalChannels(), input.getSampleRate(), options);
        if (token !== spectrogramGeneration) {
          return;
        }
        cache.set(originalKey, nextOriginal);
        original.value = nextOriginal;
      }
      input.setError(null);
      // 流式模式没有处理后声道，跳过处理后频谱图（避免以空声道计算报错）。
      if (input.hasProcessed() && input.getProcessedChannels().length > 0) {
        const processedKey = keyFor("processed");
        const cachedProcessed = cache.get(processedKey);
        if (cachedProcessed) {
          processed.value = cachedProcessed;
        } else {
          const nextProcessed = await computeSpectrogramAsync(
            input.getProcessedChannels(),
            input.getSampleRate(),
            options,
          );
          if (token !== spectrogramGeneration) {
            return;
          }
          cache.set(processedKey, nextProcessed);
          processed.value = nextProcessed;
        }
      } else {
        processed.value = null;
      }
    } catch (error) {
      if (token !== spectrogramGeneration) {
        return;
      }
      input.setError(normalizeVisualError(error).message);
    }
  };

  const reload = async (): Promise<void> => {
    spectrogramGeneration += 1;
    await recompute(spectrogramGeneration);
  };

  /**
   * 视口变化后的去抖重算（缩放/滚动优先命中缓存）。
   */
  const scheduleViewportReload = (): void => {
    if (viewportTimer !== null) {
      clearTimeout(viewportTimer);
    }
    viewportTimer = setTimeout(() => {
      viewportTimer = null;
      void reload();
    }, 120);
  };

  const runAnalyzer = async (): Promise<void> => {
    if (!input.isEnabled() || input.getOriginalChannels().length === 0) {
      return;
    }
    analyzerGeneration += 1;
    const token = analyzerGeneration;
    const head = input.getPlayheadSample();
    const fftSize = input.getSettings().fftSize === 2048 ? 2048 : 4096;
    try {
      const nextOriginal = await analyzeSpectrumAsync(
        input.getOriginalChannels(),
        input.getSampleRate(),
        head,
        fftSize,
      );
      if (token !== analyzerGeneration) {
        return;
      }
      analyzerOriginal.value = Array.from(nextOriginal);
      if (input.hasProcessed() && input.getProcessedChannels().length > 0) {
        const nextProcessed = await analyzeSpectrumAsync(
          input.getProcessedChannels(),
          input.getSampleRate(),
          head,
          fftSize,
        );
        if (token !== analyzerGeneration) {
          return;
        }
        analyzerProcessed.value = Array.from(nextProcessed);
      } else {
        analyzerProcessed.value = null;
      }
    } catch (error) {
      if (token === analyzerGeneration) {
        input.setError(normalizeVisualError(error).message);
      }
    }
  };

  let inFlight = false,
    again = false,
    urgent = false;
  // 连续播放只覆盖待采样位置，不推迟已经约定的刷新时间。
  const scheduleAnalyzer = (immediate = false): void => {
    if (inFlight) {
      again = true;
      urgent ||= immediate;
      return;
    }
    if (analyzerTimer !== null) {
      if (!immediate) return;
      clearTimeout(analyzerTimer);
    }
    analyzerTimer = setTimeout(
      () => {
        analyzerTimer = null;
        inFlight = true;
        void runAnalyzer().finally(() => {
          inFlight = false;
          if (again) {
            again = false;
            const force = urgent;
            urgent = false;
            scheduleAnalyzer(force);
          }
        });
      },
      immediate ? 0 : 200,
    );
  };
  const clear = (): void => {
    spectrogramGeneration++;
    analyzerGeneration++;
    again = false;
    urgent = false;
    analyzerOriginal.value = null;
    analyzerProcessed.value = null;
    if (analyzerTimer !== null) {
      clearTimeout(analyzerTimer);
      analyzerTimer = null;
    }
    if (viewportTimer !== null) {
      clearTimeout(viewportTimer);
      viewportTimer = null;
    }
    original.value = null;
    processed.value = null;
    cache.clear();
  };

  const dispose = (): void => {
    clear();
    if (analyzerTimer !== null) {
      clearTimeout(analyzerTimer);
      analyzerTimer = null;
    }
    if (viewportTimer !== null) {
      clearTimeout(viewportTimer);
      viewportTimer = null;
    }
    cache.clear();
  };

  return {
    original,
    processed,
    analyzerOriginal,
    analyzerProcessed,
    reload,
    scheduleViewportReload,
    scheduleAnalyzer,
    clear,
    dispose,
  };
}
