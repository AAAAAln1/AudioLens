/**
 * 波形绘制：多分辨率峰值主图与选区/播放头 overlay。
 *
 * 主 Canvas 只绘制音频；播放头与选区绘制在独立 overlay Canvas，
 * 播放时只重绘 overlay，避免整图重绘。
 */
import { readPeakColumns, type PeakColumns, type PeakPyramid } from "../../core/visual/peaks";
import { formatTime, type OverlayMode, type VisualizationState } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";
import { WAVEFORM_PADDING } from "../display/padding";
import { markOnce } from "./frame-marks";

/** 绘制数据源。 */
export interface WaveformDrawInput {
  /** 主画布。 */
  overprint?(): boolean;
  getCanvas(): HTMLCanvasElement | null;
  /** overlay 画布。 */
  getOverlay(): HTMLCanvasElement | null;
  /** 当前宽度。 */
  getWidth(): number;
  /** 当前高度。 */
  getHeight(): number;
  /** 原始峰值。 */
  getPeaks(): PeakPyramid | null;
  /** 处理后峰值。 */
  getProcessedPeaks(): PeakPyramid | null;
  /** 可视化状态。 */
  getState(): VisualizationState;
  /** 采样率。 */
  getSampleRate(): number;
  /** 可见范围。 */
  getVisibleRange(): { startSample: number; endSample: number };
}

/** 波形绘制器。 */
export interface WaveformDrawer {
  /** 立即绘制主图。 */
  draw(): void;
  /** 下一帧绘制主图。 */
  scheduleDraw(): void;
  /** 绘制 overlay：选区与播放头。 */
  drawOverlay(): void;
  /** 取消挂起的帧。 */
  dispose(): void;
}

/** 主图和播放头共用同一主题的颜色快照，不在播放期间反复查询布局。 */
function readColors(theme: string | undefined) {
  const style = typeof window === "undefined" ? null : window.getComputedStyle(document.documentElement);
  const color = (name: string, fallback: string) => style?.getPropertyValue(name).trim() || fallback;
  return {
    theme,
    textColor: color("--color-text-muted", "#a6b9ba"),
    borderColor: color("--color-border-subtle", "#25373a"),
    originalColor: color("--color-signal-original", "#97c9fa"),
    processedColor: color("--color-signal-processed", "#ffb679"),
    overlapColor: color("--color-active", "#333968"),
    dangerColor: color("--color-status-error", "#ffa8a4"),
    accent: color("--color-accent", "#b4f6d5"),
    playheadColor: color("--color-text", "#f2f4ed"),
  };
}

/**
 * 合并双声道峰值（mono 模式）。
 *
 * @param left 左
 * @param right 右
 * @returns 合并列
 */
function mergeColumns(left: PeakColumns, right: PeakColumns): PeakColumns {
  const min: number[] = [];
  const max: number[] = [];
  const rms: number[] = [];
  for (let i = 0; i < left.min.length; i += 1) {
    min.push(Math.min(left.min[i] ?? 0, right.min[i] ?? 0));
    max.push(Math.max(left.max[i] ?? 0, right.max[i] ?? 0));
    rms.push(((left.rms[i] ?? 0) + (right.rms[i] ?? 0)) / 2);
  }
  return { min, max, rms };
}

/**
 * 为某路音频读取显示列。
 *
 * @param pyramid 峰值金字塔
 * @param channel 声道
 * @param columns 列数
 * @param range 可见范围
 * @param mono 是否单声道合并
 * @returns 列
 */
function columnsFor(
  pyramid: PeakPyramid,
  channel: number,
  columns: number,
  range: { startSample: number; endSample: number },
  mono: boolean,
): PeakColumns {
  const primary = readPeakColumns(pyramid, channel, range.startSample, range.endSample, columns);
  if (!mono || pyramid.channelCount < 2) {
    return primary;
  }
  const secondary = readPeakColumns(pyramid, channel + 1, range.startSample, range.endSample, columns);
  return mergeColumns(primary, secondary);
}

/**
 * 选择时间轴步长。
 *
 * @param visibleSeconds 可见秒数
 * @returns 步长秒
 */
function tickStep(visibleSeconds: number): number {
  const candidates = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const target = visibleSeconds / 6;
  for (const candidate of candidates) {
    if (candidate >= target) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1] ?? 300;
}

/**
 * 创建波形绘制器。
 *
 * @param input 数据源
 * @returns 绘制器
 */
export function createWaveformDrawer(input: WaveformDrawInput): WaveformDrawer {
  let frameHandle: number | null = null;
  let colors: ReturnType<typeof readColors> | undefined;

  const prepare = (element: HTMLCanvasElement, context: CanvasRenderingContext2D) => {
    const theme = typeof document === "undefined" ? undefined : document.documentElement.dataset.theme;
    if (!colors || colors.theme !== theme) colors = readColors(theme);
    const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
    const cssWidth = Math.max(1, input.getWidth());
    const cssHeight = Math.max(1, input.getHeight());
    const width = Math.round(cssWidth * dpr);
    const height = Math.round(cssHeight * dpr);
    // 即使数值未变，写入 width 或 height 也会重新初始化整张画布。
    if (element.width !== width) element.width = width;
    if (element.height !== height) element.height = height;
    if (element.style.width !== `${cssWidth}px`) element.style.width = `${cssWidth}px`;
    if (element.style.height !== `${cssHeight}px`) element.style.height = `${cssHeight}px`;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.globalAlpha = 1;
    context.clearRect(0, 0, width / dpr, height / dpr);
    return { cssWidth, cssHeight, colors };
  };

  const draw = (): void => {
    const element = input.getCanvas();
    const peaks = input.getPeaks();
    if (!element || !peaks) {
      return;
    }
    const context = element.getContext("2d");
    if (!context) {
      return;
    }
    const { cssWidth, cssHeight, colors: palette } = prepare(element, context);
    const { textColor, borderColor, originalColor, processedColor, overlapColor, dangerColor } = palette;

    const padding = WAVEFORM_PADDING;
    const plotWidth = Math.max(1, cssWidth - padding.left - padding.right);
    const plotHeight = Math.max(1, cssHeight - padding.top - padding.bottom);
    const range = input.getVisibleRange();
    const span = Math.max(1, range.endSample - range.startSample);
    const channelCount = Math.max(1, Math.min(2, peaks.channelCount));
    const state = input.getState();
    const trackCount = state.channelMode === "stereo" ? channelCount : 1;

    const columns = Math.max(1, Math.floor(plotWidth));
    const sampleRate = input.getSampleRate();
    const mono = state.channelMode === "mono";

    const overlayMode: OverlayMode = state.overlayMode;
    const showOriginal =
      !input.getProcessedPeaks() || overlayMode === "original" || overlayMode === "both" || overlayMode === "diff";
    const processedPeaks = input.getProcessedPeaks();
    const showProcessed =
      Boolean(processedPeaks) && (overlayMode === "processed" || overlayMode === "both" || overlayMode === "diff");

    context.strokeStyle = borderColor;
    context.lineWidth = 1;
    const dual = showOriginal && showProcessed;
    const separate = dual && (overlayMode === "diff" || !input.overprint?.());
    const lanes = separate ? 2 : trackCount;
    const trackHeight = plotHeight / lanes;
    for (let track = 0; track <= lanes; track += 1) {
      const y = padding.top + track * trackHeight;
      context.beginPath();
      context.moveTo(padding.left, y);
      context.lineTo(padding.left + plotWidth, y);
      context.stroke();
    }

    context.font = cssWidth >= 650 ? "13px Consolas, monospace" : "11px system-ui, sans-serif";
    context.fillStyle = textColor;
    const visibleSeconds = span / sampleRate;
    const step = tickStep(visibleSeconds * Math.max(1, 510 / plotWidth));
    const firstTick = Math.ceil(range.startSample / sampleRate / step) * step;
    let labelEnd = -1;
    for (let seconds = firstTick; seconds * sampleRate < range.endSample; seconds += step) {
      const sample = seconds * sampleRate;
      const x = padding.left + ((sample - range.startSample) / span) * plotWidth;
      context.strokeStyle = borderColor;
      context.globalAlpha = 0.5;
      context.beginPath();
      context.moveTo(x, padding.top);
      context.lineTo(x, padding.top + plotHeight);
      context.stroke();
      context.globalAlpha = 1;
      const label = step < 1 ? `${(seconds * 1000).toFixed(0)}ms` : formatTime(sample, sampleRate);
      const labelWidth = label.length * (cssWidth >= 650 ? 7.3 : 6.5);
      const labelStart = Math.min(x + 2, cssWidth - labelWidth - 2);
      if (labelStart > labelEnd) {
        context.fillText(label, labelStart, cssHeight - 6);
        labelEnd = labelStart + labelWidth + 8;
      }
    }

    for (let track = 0; track < lanes; track++) {
      const channel = separate ? 0 : track;
      const a = showOriginal && (!separate || track === 0),
        b = showProcessed && (!separate || track === 1);
      const top = padding.top + track * trackHeight;
      const mid = top + trackHeight / 2;
      const amplitude = (trackHeight / 2) * 0.92;
      const ink = b && !a ? processedColor : originalColor;
      context.fillStyle = ink;
      context.fillRect(5, mid - 2, 10, 1);
      if (b && !a) context.fillRect(5, mid + 2, 10, 1);
      const stacked = dual && !separate;
      if (stacked) {
        context.fillStyle = processedColor;
        context.fillRect(5, mid + 2, 10, 2);
        context.fillStyle = textColor;
      }
      const laneName = stacked ? (trackCount === 1 ? "A+B" : channel === 0 ? "L" : "R") : a ? "A" : "B";
      context.fillText(laneName, 19, mid + 4);
      const source = a ? peaks : processedPeaks;
      if (!source) continue;
      const primary = columnsFor(source, channel, columns, range, mono || separate);
      const second = stacked && processedPeaks ? columnsFor(processedPeaks, channel, columns, range, mono) : null;
      for (let column = 0; column < columns; column += 1) {
        const x = padding.left + column;
        const low = primary.min[column] ?? 0;
        const high = primary.max[column] ?? 0;
        const rms = primary.rms[column] ?? 0;
        const yHigh = mid - high * amplitude;
        const yLow = mid - low * amplitude;
        context.fillStyle = ink;
        context.globalAlpha = second ? 1 : 0.68;
        context.fillRect(x, yHigh, 1, Math.max(1, yLow - yHigh));
        context.globalAlpha = 1;
        if (second) {
          // 仅将两个峰值区间的交集画为中性色，保留被包含轨道的边界。
          const bTop = mid - (second.max[column] ?? 0) * amplitude;
          const bBottom = mid - (second.min[column] ?? 0) * amplitude;
          const start = Math.max(yHigh, bTop);
          const end = Math.min(yLow, bBottom);
          context.fillStyle = processedColor;
          context.fillRect(x, bTop, 1, Math.max(1, bBottom - bTop));
          if (end > start) {
            context.fillStyle = overlapColor;
            context.fillRect(x, start, 1, end - start);
            if (yHigh !== bTop) {
              context.fillStyle = yHigh > bTop ? originalColor : processedColor;
              context.fillRect(x, start, 1, Math.min(1.5, end - start));
            }
            if (yLow !== bBottom) {
              context.fillStyle = yLow < bBottom ? originalColor : processedColor;
              context.fillRect(x, Math.max(start, end - 1.5), 1, Math.min(1.5, end - start));
            }
          }
        } else {
          // 亮芯表示该列的均方根幅度，限制在真实峰值范围内。
          const start = Math.max(yHigh, mid - rms * amplitude);
          const end = Math.min(yLow, mid + rms * amplitude);
          if (end > start) context.fillRect(x, start, 1, end - start);
        }
        if (a && (low <= -0.999 || high >= 0.999) && rms > 0.05) {
          context.fillStyle = dangerColor;
          context.fillRect(x, top + 2, 1, 3);
        }
      }
      if (!dual && trackCount > 1) {
        context.fillStyle = textColor;
        context.fillText(channel === 0 ? "L" : "R", 39, mid + 4);
      }
    }

    if (peaks.maxAbs >= 0.999) {
      context.fillStyle = dangerColor;
      context.fillText(t("visual.clipping"), 12, padding.top + 12);
    }
    markOnce("audiolens:waveform-first-frame");
  };

  const scheduleDraw = (): void => {
    if (typeof requestAnimationFrame !== "function") {
      draw();
      return;
    }
    if (frameHandle !== null) {
      return;
    }
    frameHandle = requestAnimationFrame(() => {
      frameHandle = null;
      draw();
    });
  };

  const drawOverlay = (): void => {
    const element = input.getOverlay();
    if (!element) {
      return;
    }
    const context = element.getContext("2d");
    if (!context) {
      return;
    }
    const { cssWidth, cssHeight, colors: palette } = prepare(element, context);
    const padding = WAVEFORM_PADDING;
    const plotWidth = Math.max(1, cssWidth - padding.left - padding.right);
    const range = input.getVisibleRange();
    const span = Math.max(1, range.endSample - range.startSample);
    const xFor = (sample: number): number => padding.left + ((sample - range.startSample) / span) * plotWidth;
    const { accent, playheadColor } = palette;
    const state = input.getState();
    const start = state.selectionStartSample;
    const end = state.selectionEndSample;
    if (end > start) {
      const x1 = Math.max(padding.left, Math.min(padding.left + plotWidth, xFor(start)));
      const x2 = Math.max(padding.left, Math.min(padding.left + plotWidth, xFor(end)));
      context.fillStyle = accent;
      context.globalAlpha = 0.07;
      context.fillRect(Math.min(x1, x2), padding.top, Math.abs(x2 - x1), cssHeight - padding.top - padding.bottom);
      context.globalAlpha = 1;
      context.strokeStyle = accent;
      context.lineWidth = 2;
      for (const x of [x1, x2]) {
        context.beginPath();
        context.moveTo(x, padding.top);
        context.lineTo(x, cssHeight - padding.bottom);
        context.stroke();
      }
    }
    const playheadX = xFor(state.playheadSample);
    if (playheadX >= padding.left - 1 && playheadX <= padding.left + plotWidth + 1) {
      context.strokeStyle = playheadColor;
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(playheadX, padding.top);
      context.lineTo(playheadX, cssHeight - padding.bottom);
      context.stroke();
    }
  };

  const dispose = (): void => {
    if (frameHandle !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameHandle);
      frameHandle = null;
    }
  };

  return { draw, scheduleDraw, drawOverlay, dispose };
}
