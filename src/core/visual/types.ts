/**
 * 可视化状态模型与视口计算。
 *
 * 纯函数，不依赖 DOM；UI 只负责把状态映射到 Canvas。
 */

/** 视图模式。 */
export type VisualizationViewMode = "composite" | "waveform" | "spectrogram" | "spectrum" | "split";

/** 声道模式。 */
export type ChannelMode = "stereo" | "mono" | "single";

/** 叠加模式。 */
export type OverlayMode = "original" | "processed" | "both" | "diff";

/** 频率轴。 */
export type FrequencyScale = "linear" | "log";

/** 色图。 */
export type ColorMap = "magma" | "viridis" | "ice";

/** 频谱参数。 */
export interface SpectrogramSettings {
  /** FFT 长度。 */
  readonly fftSize: 2048 | 4096;
  /** 最小 hop。 */
  readonly hopSize: 512 | 1024;
  /** 窗函数。 */
  readonly window: "hann";
  /** 显示下限 dBFS。 */
  readonly minDb: number;
  /** 显示上限 dBFS。 */
  readonly maxDb: number;
  /** 色图。 */
  readonly colorMap: ColorMap;
  /** 频率轴。 */
  readonly freqScale: FrequencyScale;
}

/** 可见采样区间。 */
export interface VisibleSampleRange {
  /** 起点采样。 */
  readonly startSample: number;
  /** 终点采样（不含）。 */
  readonly endSample: number;
}

/** 可视化状态。 */
export interface VisualizationState {
  /** 视图模式。 */
  readonly viewMode: VisualizationViewMode;
  /** 缩放倍数 1–64。 */
  readonly zoom: number;
  /** 水平滚动像素（基于缩放后的虚拟宽度）。 */
  readonly scrollPx: number;
  /** 选区起点（采样）。 */
  readonly selectionStartSample: number;
  /** 选区终点（采样）。 */
  readonly selectionEndSample: number;
  /** 声道模式。 */
  readonly channelMode: ChannelMode;
  /** 叠加模式。 */
  readonly overlayMode: OverlayMode;
  /** 频谱参数。 */
  readonly spectrogram: SpectrogramSettings;
  /** 播放头（采样）。 */
  readonly playheadSample: number;
  /** 可见范围；由 UI 按视口宽度计算。 */
  readonly visibleRange: VisibleSampleRange | null;
}

/** 最小缩放。 */
export const MIN_ZOOM = 1;

/** 最大缩放。 */
export const MAX_ZOOM = 64;

/**
 * 创建默认可视化状态。
 *
 * @param totalSamples 总采样数
 * @returns 状态
 */
export function createVisualizationState(totalSamples = 0): VisualizationState {
  return {
    viewMode: "composite",
    zoom: 1,
    scrollPx: 0,
    selectionStartSample: 0,
    selectionEndSample: Math.max(0, totalSamples),
    channelMode: "stereo",
    overlayMode: "both",
    spectrogram: {
      fftSize: 2048,
      hopSize: 512,
      window: "hann",
      minDb: -100,
      maxDb: 0,
      colorMap: "ice",
      freqScale: "log",
    },
    playheadSample: 0,
    visibleRange: null,
  };
}

/**
 * 限制数值。
 *
 * @param value 数值
 * @param min 最小
 * @param max 最大
 * @returns 限制值
 */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * 规范化选区：排序、限制在音频范围、允许空选区。
 *
 * @param startSample 起点
 * @param endSample 终点
 * @param totalSamples 总采样
 * @returns 选区
 */
export function normalizeSelection(
  startSample: number,
  endSample: number,
  totalSamples: number,
): { startSample: number; endSample: number } {
  const total = Math.max(0, Math.round(totalSamples));
  const a = clamp(Math.round(startSample), 0, total);
  const b = clamp(Math.round(endSample), 0, total);
  return { startSample: Math.min(a, b), endSample: Math.max(a, b) };
}

/**
 * 判断选区是否有效（长度 > 0）。
 *
 * @param startSample 起点
 * @param endSample 终点
 * @returns 是否有效
 */
export function hasSelection(startSample: number, endSample: number): boolean {
  return endSample > startSample;
}

/**
 * 计算可见范围。
 *
 * @param totalSamples 总采样
 * @param zoom 缩放
 * @param scrollPx 滚动像素
 * @param viewportWidth 视口宽度
 * @returns 可见范围
 */
export function computeVisibleRange(
  totalSamples: number,
  zoom: number,
  scrollPx: number,
  viewportWidth: number,
): VisibleSampleRange {
  const total = Math.max(0, Math.round(totalSamples));
  const safeZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const width = Math.max(1, viewportWidth);
  const span = total / safeZoom;
  if (span >= total || safeZoom === 1) {
    return { startSample: 0, endSample: total };
  }
  const virtualWidth = width * safeZoom;
  const maxScroll = virtualWidth - width;
  const scroll = clamp(scrollPx, 0, maxScroll);
  const fraction = maxScroll > 0 ? scroll / virtualWidth : 0;
  const start = clamp(Math.round(fraction * total), 0, Math.max(0, total - span));
  return { startSample: start, endSample: Math.min(total, Math.round(start + span)) };
}

/**
 * 以视口比例锚点缩放，保持锚点下采样位置不变。
 *
 * @param state 状态
 * @param factor 缩放因子（>1 放大）
 * @param anchorRatio 锚点（0–1，视口内位置）
 * @param totalSamples 总采样
 * @param viewportWidth 视口宽度
 * @returns 新缩放与滚动
 */
export function zoomAtAnchor(
  state: VisualizationState,
  factor: number,
  anchorRatio: number,
  totalSamples: number,
  viewportWidth: number,
): { zoom: number; scrollPx: number } {
  const nextZoom = clamp(state.zoom * factor, MIN_ZOOM, MAX_ZOOM);
  if (nextZoom === state.zoom) {
    return { zoom: state.zoom, scrollPx: state.scrollPx };
  }
  const width = Math.max(1, viewportWidth);
  const current = computeVisibleRange(totalSamples, state.zoom, state.scrollPx, width);
  const anchorSample = current.startSample + (current.endSample - current.startSample) * clamp(anchorRatio, 0, 1);
  const span = totalSamples / nextZoom;
  const start = clamp(anchorSample - span * clamp(anchorRatio, 0, 1), 0, Math.max(0, totalSamples - span));
  const virtualWidth = width * nextZoom;
  const maxScroll = Math.max(0, virtualWidth - width);
  const fraction = totalSamples - span > 0 ? start / (totalSamples - span) : 0;
  return { zoom: nextZoom, scrollPx: fraction * maxScroll };
}

/**
 * 判断某采样是否在选区内。
 *
 * @param sample 采样
 * @param start 起点
 * @param end 终点
 * @returns 是否在选区内
 */
export function sampleInSelection(sample: number, start: number, end: number): boolean {
  return end > start && sample >= start && sample < end;
}

/**
 * 格式化时间。
 *
 * @param samples 采样
 * @param sampleRate 采样率
 * @returns mm:ss.mmm
 */
export function formatTime(samples: number, sampleRate: number): string {
  if (!Number.isFinite(samples) || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return "0:00.000";
  }
  const totalSeconds = Math.max(0, samples) / sampleRate;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${minutes}:${seconds.toFixed(3).padStart(6, "0")}`;
}

/**
 * 格式化频率。
 *
 * @param hz 频率
 * @returns 文本
 */
export function formatHz(hz: number): string {
  if (!Number.isFinite(hz)) {
    return "—";
  }
  if (hz >= 1000) {
    return `${(hz / 1000).toFixed(2)} kHz`;
  }
  return `${hz.toFixed(0)} Hz`;
}
