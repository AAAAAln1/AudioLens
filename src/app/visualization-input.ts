/**
 * 可视化输入契约：数据源、采样率与流式播放信息。
 */
import type { PeakPyramid } from "../core/visual/peaks";
import type { OverlayMode, VisualizationViewMode } from "../core/visual/types";

/** 显示波形的视图模式（复合模式同时显示波形与频谱图）。 */
export const WAVEFORM_MODES: readonly VisualizationViewMode[] = ["waveform", "split", "composite"];

/** 显示频谱图的视图模式。 */
export const SPECTROGRAM_MODES: readonly VisualizationViewMode[] = ["spectrogram", "split", "composite"];

/** 并排显示原声与处理后频谱图的叠加模式。 */
export const BOTH_OVERLAY_MODES: readonly OverlayMode[] = ["both", "diff"];

/** 可视化数据源与回调。 */
export interface VisualizationInput {
  /** 原始声道。 */
  getOriginalChannels(): readonly Float32Array[];
  /** 处理后声道。 */
  getProcessedChannels(): readonly Float32Array[];
  /** 采样率。 */
  getSampleRate(): number;
  /** 等响度匹配增益。 */
  getMatchGainDb(): number;
  /** 选区变化回调。 */
  onSelectionChange(start: number, end: number): void;
  /** 总采样数（流式模式下声道数组为空）。 */
  getTotalSamples?(): number;
  /** 预构建的原声峰值金字塔（流式模式）。 */
  getOriginalPeaks?(): PeakPyramid | null;
  /** 预构建的处理后峰值金字塔（流式模式）。 */
  getProcessedPeaks?(): PeakPyramid | null;
  /** 流式播放 URL。 */
  getAudioUrls?(): {
    readonly original: string;
    readonly processed: string | null;
    readonly totalSamples: number;
  } | null;
  /** 处理中为 true：暂停频谱图与分析器计算，保证主线程响应。 */
  isSuspended?(): boolean;
}
