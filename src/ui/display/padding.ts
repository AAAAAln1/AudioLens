/**
 * 画布内边距：绘制与指针换算共用同一份常量，避免两处数值漂移导致点击定位偏移。
 */
export interface PlotPadding {
  /** 左侧（坐标轴标签区）。 */
  readonly left: number;
  /** 右侧。 */
  readonly right: number;
  /** 顶部。 */
  readonly top: number;
  /** 底部（时间刻度区）。 */
  readonly bottom: number;
}

/** 波形画布内边距。 */
export const WAVEFORM_PADDING: PlotPadding = { left: 52, right: 8, top: 8, bottom: 20 };

/** 频谱图内边距。 */
export const SPECTROGRAM_PADDING: PlotPadding = { left: 52, right: 8, top: 8, bottom: 20 };

/** 频谱分析器内边距。 */
export const ANALYZER_PADDING: PlotPadding = { left: 40, right: 8, top: 8, bottom: 18 };
