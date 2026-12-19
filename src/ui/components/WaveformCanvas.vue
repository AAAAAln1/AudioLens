<script setup lang="ts">
import { timeSelection } from "../display/time-selection";
import { useInk } from "../display/ink";
/**
 * 专业波形图：多分辨率峰值、双声道、原声/处理后叠加、选区与播放头。
 *
 * 主 Canvas 只绘制音频；播放头与选区绘制在独立 overlay Canvas，
 * 播放时只重绘 overlay，避免整图重绘。绘制细节见 waveform-draw.ts。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PeakPyramid } from "../../core/visual/peaks";
import { computeVisibleRange, formatTime, hasSelection, type VisualizationState } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";
import { WAVEFORM_PADDING } from "../display/padding";
import { markOnce, releaseMarks } from "./frame-marks";
import { createWaveformDrawer } from "./waveform-draw";

const props = defineProps<{
  original: readonly Float32Array[];
  processed?: readonly Float32Array[];
  sampleRate: number;
  originalPeaks: PeakPyramid | null;
  processedPeaks?: PeakPyramid | null;
  totalSamples?: number;
  state: VisualizationState;
  title: string;
  overprint?: boolean;
}>();

const emit = defineEmits<{
  seek: [sample: number];
  select: [start: number, end: number];
  zoom: [factor: number, anchorRatio: number];
  scroll: [deltaPx: number];
}>();

const wrapper = ref<HTMLDivElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const overlay = ref<HTMLCanvasElement | null>(null);
const width = ref(640);
const height = ref(220);
let resizeObserver: ResizeObserver | null = null;
let dragging = false;
let dragStartSample = 0;
let dragAnchorSample = 0;
let dragBaseStart = 0;
let dragBaseEnd = 0;
let shiftExtend = false;

// 流式模式下声道数组为空，必须优先使用来源声明的总采样数。
const totalSamples = computed<number>(() =>
  props.totalSamples && props.totalSamples > 0 ? props.totalSamples : (props.original[0]?.length ?? 0),
);

const visibleRange = computed(() =>
  computeVisibleRange(totalSamples.value, props.state.zoom, props.state.scrollPx, width.value),
);

const summary = computed<string>(() => {
  const duration = `${formatTime(totalSamples.value, props.sampleRate)}`;
  const visible = visibleRange.value;
  const selection = hasSelection(props.state.selectionStartSample, props.state.selectionEndSample)
    ? t("visual.summary.selection")
        .replace("{start}", formatTime(props.state.selectionStartSample, props.sampleRate))
        .replace("{end}", formatTime(props.state.selectionEndSample, props.sampleRate))
    : t("visual.summary.noSelection");
  return t("visual.summary.waveform")
    .replace("{duration}", duration)
    .replace("{start}", formatTime(visible.startSample, props.sampleRate))
    .replace("{end}", formatTime(visible.endSample, props.sampleRate))
    .replace("{selection}", selection)
    .replace("{playhead}", formatTime(props.state.playheadSample, props.sampleRate));
});

const drawer = createWaveformDrawer({
  overprint: () => !!props.overprint,
  getCanvas: () => canvas.value,
  getOverlay: () => overlay.value,
  getWidth: () => width.value,
  getHeight: () => height.value,
  getPeaks: () => props.originalPeaks,
  getProcessedPeaks: () => props.processedPeaks ?? null,
  getState: () => props.state,
  getSampleRate: () => props.sampleRate,
  getVisibleRange: () => visibleRange.value,
});

const scheduleDraw = drawer.scheduleDraw;
const drawOverlay = drawer.drawOverlay;

/**
 * 采样点转 x 比例。
 *
 * @param clientX 指针 x
 * @returns { sample, ratio }
 */
function pointerSample(clientX: number): { sample: number; ratio: number } {
  const rect = wrapper.value?.getBoundingClientRect();
  if (!rect) {
    return { sample: 0, ratio: 0 };
  }
  const paddingLeft = WAVEFORM_PADDING.left;
  const plotWidth = Math.max(1, rect.width - paddingLeft - WAVEFORM_PADDING.right);
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left - paddingLeft) / plotWidth));
  const range = visibleRange.value;
  const sample = range.startSample + ratio * (range.endSample - range.startSample);
  return { sample: Math.round(sample), ratio };
}

/**
 * 指针按下：定位并开始选区。
 *
 * @param event 指针事件
 */
function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) {
    return;
  }
  const { sample } = pointerSample(event.clientX);
  keyboard.reset();
  dragging = true;
  dragStartSample = sample;
  dragAnchorSample = sample;
  dragBaseStart = props.state.selectionStartSample;
  dragBaseEnd = props.state.selectionEndSample;
  shiftExtend = event.shiftKey;
  const target = event.currentTarget as HTMLElement | null;
  if (target && typeof target.setPointerCapture === "function") {
    target.setPointerCapture(event.pointerId);
  }
  emit("seek", sample);
  if (!shiftExtend) {
    emit("select", sample, sample);
  }
}

/**
 * 指针移动：拖动创建/扩展选区。
 *
 * @param event 指针事件
 */
function onPointerMove(event: PointerEvent): void {
  if (!dragging) {
    return;
  }
  const { sample } = pointerSample(event.clientX);
  if (Math.abs(sample - dragStartSample) < 2) {
    return;
  }
  if (shiftExtend) {
    if (sample >= dragAnchorSample) {
      emit("select", Math.min(dragBaseStart, dragAnchorSample), sample);
    } else {
      emit("select", sample, Math.max(dragBaseEnd, dragAnchorSample));
    }
    return;
  }
  emit("select", Math.min(dragStartSample, sample), Math.max(dragStartSample, sample));
}

/**
 * 指针抬起。
 *
 * @param event 指针事件
 */
function onPointerUp(event: PointerEvent): void {
  if (!dragging) {
    return;
  }
  dragging = false;
  const target = event.currentTarget as HTMLElement | null;
  if (target && typeof target.hasPointerCapture === "function" && target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId);
  }
}

/**
 * 双击全选/清除选区。
 */
function onDoubleClick(): void {
  if (hasSelection(props.state.selectionStartSample, props.state.selectionEndSample)) {
    emit("select", 0, 0);
  } else {
    emit("select", 0, totalSamples.value);
  }
}

/**
 * 滚轮：Ctrl/Cmd 缩放，Shift 水平滚动。
 *
 * @param event 滚轮事件
 */
function onWheel(event: WheelEvent): void {
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    const { ratio } = pointerSample(event.clientX);
    emit("zoom", event.deltaY < 0 ? 1.25 : 0.8, ratio);
    return;
  }
  if (event.shiftKey) {
    event.preventDefault();
    emit("scroll", event.deltaY);
  }
}

/**
 * 键盘：方向键移动播放头，Shift 扩展选区。
 *
 * @param event 键盘事件
 */
const keyboard = timeSelection(
  () => props.state,
  () => totalSamples.value,
  () => visibleRange.value.endSample - visibleRange.value.startSample,
  (n) => emit("seek", n),
  (a, b) => emit("select", a, b),
);
const onKeyDown = keyboard.key;

/**
 * 同步尺寸。
 */
function measure(): void {
  const element = wrapper.value;
  if (!element) {
    return;
  }
  width.value = Math.max(1, element.clientWidth);
  height.value = Math.max(1, element.clientHeight);
  scheduleDraw();
  drawOverlay();
}

onMounted(() => {
  markOnce("audiolens:waveform-mount");
  measure();
  if (typeof ResizeObserver !== "undefined" && wrapper.value) {
    resizeObserver = new ResizeObserver(() => measure());
    resizeObserver.observe(wrapper.value);
  } else if (typeof window !== "undefined") {
    window.addEventListener("resize", measure);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (typeof window !== "undefined") {
    window.removeEventListener("resize", measure);
  }
  drawer.dispose();
  releaseMarks(["audiolens:waveform-mount", "audiolens:waveform-first-frame"]);
});

// 播放时会替换整个 state，逐项比较才能让播放头移动只刷新叠层。
watch(
  [
    () => props.originalPeaks,
    () => props.processedPeaks,
    () => props.sampleRate,
    totalSamples,
    () => props.state.zoom,
    () => props.state.scrollPx,
    () => props.state.channelMode,
    () => props.state.overlayMode,
    () => props.overprint,
  ],
  () => {
    scheduleDraw();
    drawOverlay();
  },
);

watch(
  [() => props.state.playheadSample, () => props.state.selectionStartSample, () => props.state.selectionEndSample],
  drawOverlay,
);
useInk(() => {
  scheduleDraw();
  drawOverlay();
});
</script>

<template>
  <section class="waveform" aria-labelledby="waveform-title">
    <div class="waveform__header">
      <h3 id="waveform-title" class="waveform__title">
        <template v-if="props.processedPeaks && props.state.overlayMode === 'both'">
          <span class="waveform__key">A {{ t("verify.trackA") }}</span>
          <span class="waveform__key waveform__key--processed">B {{ t("verify.trackB") }}</span>
          <span v-if="props.overprint" class="waveform__key waveform__key--common">{{ t("verify.common") }}</span>
          <span class="waveform__mode">{{ t(props.overprint ? "ink.stackedWave" : "ink.splitWave") }}</span>
        </template>
        <template v-else>{{ props.title }}</template>
      </h3>
      <span class="waveform__readout">
        {{ formatTime(props.state.playheadSample, props.sampleRate) }} /
        {{ formatTime(totalSamples, props.sampleRate) }}
      </span>
    </div>
    <div
      ref="wrapper"
      class="waveform__stage"
      role="application"
      tabindex="0"
      :aria-label="summary"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @dblclick="onDoubleClick"
      @wheel="onWheel"
      @keydown="onKeyDown"
    >
      <canvas ref="canvas" class="waveform__canvas" aria-hidden="true" />
      <canvas ref="overlay" class="waveform__canvas waveform__canvas--overlay" aria-hidden="true" />
      <p v-if="!props.originalPeaks" class="waveform__status">{{ t("visual.computing") }}</p>
    </div>
    <p class="visually-hidden" data-testid="waveform-summary">{{ summary }}</p>
  </section>
</template>
