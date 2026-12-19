/**
 * 可视化视口操作：缩放、适配、滚动与跟随播放头。
 */
import { MIN_ZOOM, zoomAtAnchor, type VisualizationState } from "../core/visual/types";

/** 视口操作依赖。 */
export interface ViewportInput {
  /** 当前状态。 */
  getState(): VisualizationState;
  /** 写入状态字段。 */
  patchState(patch: Partial<VisualizationState>): void;
  /** 视口宽度。 */
  getViewportWidth(): number;
  /** 总采样数。 */
  getTotalSamples(): number;
  /** 可见范围。 */
  getVisibleRange(): { startSample: number; endSample: number };
  /** 是否跟随播放头。 */
  isFollowing(): boolean;
  /** 是否正在播放。 */
  isPlaying(): boolean;
}

/** 视口操作。 */
export interface ViewportOps {
  /**
   * 缩放。
   *
   * @param factor 因子
   * @param anchorRatio 锚点比例
   */
  zoom(factor: number, anchorRatio?: number): void;
  /** 适配窗口。 */
  fit(): void;
  /**
   * 滚动。
   *
   * @param deltaPx 像素增量
   */
  scrollBy(deltaPx: number): void;
  /**
   * 跟随时保持播放头居中。
   *
   * @param sample 播放头
   */
  ensurePlayheadVisible(sample: number): void;
}

/**
 * 创建视口操作。
 *
 * @param input 依赖
 * @returns 视口操作
 */
export function createViewportOps(input: ViewportInput): ViewportOps {
  const zoom = (factor: number, anchorRatio = 0.5): void => {
    const next = zoomAtAnchor(input.getState(), factor, anchorRatio, input.getTotalSamples(), input.getViewportWidth());
    input.patchState({ zoom: next.zoom, scrollPx: next.scrollPx });
  };

  const fit = (): void => {
    input.patchState({ zoom: MIN_ZOOM, scrollPx: 0 });
  };

  const scrollBy = (deltaPx: number): void => {
    const viewportWidth = input.getViewportWidth();
    const virtualWidth = viewportWidth * input.getState().zoom;
    const maxScroll = Math.max(0, virtualWidth - viewportWidth);
    const next = Math.max(0, Math.min(maxScroll, input.getState().scrollPx + deltaPx));
    input.patchState({ scrollPx: next });
  };

  const ensurePlayheadVisible = (sample: number): void => {
    const totalSamples = input.getTotalSamples();
    if (!input.isFollowing() || !input.isPlaying() || totalSamples === 0) {
      return;
    }
    const range = input.getVisibleRange();
    if (sample >= range.startSample && sample < range.endSample) {
      return;
    }
    const viewportWidth = input.getViewportWidth();
    const virtualWidth = viewportWidth * input.getState().zoom;
    const maxScroll = Math.max(0, virtualWidth - viewportWidth);
    const target = (sample / totalSamples) * virtualWidth - viewportWidth / 2;
    input.patchState({ scrollPx: Math.max(0, Math.min(maxScroll, target)) });
  };

  return { zoom, fit, scrollBy, ensurePlayheadVisible };
}
