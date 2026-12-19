<script setup lang="ts">
import { timeSelection } from "../display/time-selection";
import { useInk } from "../display/ink";
/** STFT 频谱图 / 瀑布：真实 FFT 帧渲染、对数/线性频率轴、色图与悬停读数。 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { bandMarker, diagnosticBandKey, freqRatio } from "../display/diagnostic-band";
import { cellDb, colorForDb, type SpectrogramData } from "../../core/visual/spectrogram";
import {
  computeVisibleRange,
  formatHz,
  formatTime,
  hasSelection,
  type VisualizationState,
} from "../../core/visual/types";
import { t } from "../i18n/zh-CN";
import { SPECTROGRAM_PADDING } from "../display/padding";
import { markOnce, releaseMarks } from "./frame-marks";

const props = defineProps<{
  title: string;
  processed?: boolean;
  data: SpectrogramData | null;
  sampleRate: number;
  totalSamples: number;
  state: VisualizationState;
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
const hover = ref<string>("");
const diagnosis = inject(diagnosticBandKey, null);
const band = computed(() => {
  const range = diagnosis?.value;
  if (!range || !props.data?.frameCount || props.processed) return null;
  return bandMarker(range, height.value, props.sampleRate, props.state.spectrogram.freqScale === "log");
});
const showBand = ref(true);
let resizeObserver: ResizeObserver | null = null;
let frameHandle: number | null = null;
let dragging = false;
let dragStart = 0;
let dragAnchor = 0;
let dragBaseStart = 0;
let dragBaseEnd = 0;
let shiftExtend = false;

const visibleRange = computed(() =>
  computeVisibleRange(props.totalSamples, props.state.zoom, props.state.scrollPx, width.value),
);

const summary = computed<string>(() => {
  const data = props.data;
  if (!data) {
    return t("visual.summary.notComputed");
  }
  const selection = hasSelection(props.state.selectionStartSample, props.state.selectionEndSample)
    ? t("visual.summary.selection")
        .replace("{start}", formatTime(props.state.selectionStartSample, props.sampleRate))
        .replace("{end}", formatTime(props.state.selectionEndSample, props.sampleRate))
    : t("visual.summary.noSelection");
  return t("visual.summary.spectrogram")
    .replace("{fft}", String(data.fftSize))
    .replace("{hop}", String(data.hopSize))
    .replace("{frames}", String(data.frameCount))
    .replace("{bins}", String(data.binCount))
    .replace("{selection}", selection);
});

function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") {
    return fallback;
  }
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value.length > 0 ? value : fallback;
}

function drawHeatmap(): void {
  const element = canvas.value;
  const data = props.data;
  if (!element) {
    return;
  }
  const context = element.getContext("2d");
  if (!context) {
    return;
  }
  const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
  const cssWidth = Math.max(1, width.value);
  const cssHeight = Math.max(1, height.value);
  element.width = Math.round(cssWidth * dpr);
  element.height = Math.round(cssHeight * dpr);
  element.style.width = `${cssWidth}px`;
  element.style.height = `${cssHeight}px`;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, cssWidth, cssHeight);
  const padding = SPECTROGRAM_PADDING;
  const plotWidth = Math.max(1, Math.floor(cssWidth - padding.left - padding.right));
  const plotHeight = Math.max(1, Math.floor(cssHeight - padding.top - padding.bottom));
  context.fillStyle = cssVar("--color-inset", "#0b1215");
  context.fillRect(padding.left, padding.top, plotWidth, plotHeight);
  if (!data || data.frameCount === 0) {
    context.fillStyle = cssVar("--color-text-muted", "#a6b9ba");
    context.font = "12px system-ui, sans-serif";
    context.fillText(t("visual.computing"), padding.left + 8, padding.top + 20);
    return;
  }
  const image = context.createImageData(plotWidth, plotHeight);
  const maxHz = Math.min(20000, props.sampleRate / 2);
  const log = props.state.spectrogram.freqScale === "log";
  const visible = visibleRange.value;
  const frameStart = Math.max(
    0,
    Math.floor(((visible.startSample - data.startSample) / Math.max(1, data.hopSize)) | 0),
  );
  const frameEnd = Math.min(
    data.frameCount,
    Math.ceil((visible.endSample - data.startSample) / Math.max(1, data.hopSize)),
  );
  const frameSpan = Math.max(1, frameEnd - frameStart);
  const minDb = props.state.spectrogram.minDb;
  const maxDb = props.state.spectrogram.maxDb;
  const map = props.state.spectrogram.colorMap;
  const binCount = data.binCount;
  const binAt = new Uint16Array(plotHeight);
  for (let y = 0; y < plotHeight; y += 1) {
    const ratio = 1 - y / Math.max(1, plotHeight - 1);
    const hz = log ? 20 * Math.pow(maxHz / 20, ratio) : ratio * maxHz;
    binAt[y] = Math.max(0, Math.min(binCount - 1, Math.round((hz / (props.sampleRate / 2)) * (binCount - 1))));
  }
  let offset = 0;
  for (let y = 0; y < plotHeight; y += 1) {
    const bin = binAt[y] ?? 0;
    for (let x = 0; x < plotWidth; x += 1) {
      const frame = Math.min(data.frameCount - 1, frameStart + Math.floor((x / plotWidth) * frameSpan));
      const db = data.frames[frame * binCount + bin] ?? minDb;
      const [r, g, b] = colorForDb(db, minDb, maxDb, map);
      image.data[offset] = r;
      image.data[offset + 1] = g;
      image.data[offset + 2] = b;
      image.data[offset + 3] = 255;
      offset += 4;
    }
  }
  const offscreen = document.createElement("canvas");
  offscreen.width = plotWidth;
  offscreen.height = plotHeight;
  const offscreenContext = offscreen.getContext("2d");
  if (offscreenContext) {
    offscreenContext.putImageData(image, 0, 0);
    context.drawImage(offscreen, padding.left, padding.top, plotWidth, plotHeight);
  }

  context.font = cssWidth >= 650 ? "13px Consolas, monospace" : "11px system-ui, sans-serif";
  context.fillStyle = cssVar("--color-text-muted", "#a6b9ba");
  const labels = log ? [20, 100, 500, 1000, 5000, 10000, 20000] : [0, 5000, 10000, 15000, 20000];
  let lastLabel = Infinity;
  for (const hz of labels) {
    if (hz > maxHz) {
      continue;
    }
    const ratio = freqRatio(hz, maxHz, log);
    const y = padding.top + (1 - ratio) * plotHeight;
    const labelY = Math.min(cssHeight - 18, Math.max(11, y + 4));
    if (lastLabel - labelY >= 16) {
      context.fillText(formatHz(hz).replace(".00", ""), 2, labelY);
      lastLabel = labelY;
    }
  }
  if (props.state.viewMode !== "composite") {
    const visibleSeconds = (visible.endSample - visible.startSample) / props.sampleRate;
    const stepCandidates = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120];
    const target = visibleSeconds / 5;
    const step = stepCandidates.find((candidate) => candidate >= target) ?? 120;
    const firstTick = Math.ceil(visible.startSample / props.sampleRate / step) * step;
    for (let seconds = firstTick; seconds * props.sampleRate < visible.endSample; seconds += step) {
      const sample = seconds * props.sampleRate;
      const x =
        padding.left +
        ((sample - visible.startSample) / Math.max(1, visible.endSample - visible.startSample)) * plotWidth;
      context.strokeStyle = cssVar("--color-border-subtle", "#25373a");
      context.globalAlpha = 0.6;
      context.beginPath();
      context.moveTo(x, padding.top);
      context.lineTo(x, padding.top + plotHeight);
      context.stroke();
      context.globalAlpha = 1;
      context.fillText(formatTime(sample, props.sampleRate), Math.min(x + 2, cssWidth - 72), cssHeight - 6);
    }
  }
  markOnce("audiolens:spectrogram-first-frame");
}

function drawOverlay(): void {
  const element = overlay.value;
  if (!element) {
    return;
  }
  const context = element.getContext("2d");
  if (!context) {
    return;
  }
  const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1);
  const cssWidth = Math.max(1, width.value);
  const cssHeight = Math.max(1, height.value);
  element.width = Math.round(cssWidth * dpr);
  element.height = Math.round(cssHeight * dpr);
  element.style.width = `${cssWidth}px`;
  element.style.height = `${cssHeight}px`;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, cssWidth, cssHeight);
  const padding = SPECTROGRAM_PADDING;
  const plotWidth = Math.max(1, cssWidth - padding.left - padding.right);
  const plotHeight = Math.max(1, cssHeight - padding.top - padding.bottom);
  const visible = visibleRange.value;
  const span = Math.max(1, visible.endSample - visible.startSample);
  const xFor = (sample: number): number => padding.left + ((sample - visible.startSample) / span) * plotWidth;
  const accent = cssVar("--color-accent", "#b4f6d5");
  const start = props.state.selectionStartSample;
  const end = props.state.selectionEndSample;
  if (end > start) {
    const x1 = Math.max(padding.left, Math.min(padding.left + plotWidth, xFor(start)));
    const x2 = Math.max(padding.left, Math.min(padding.left + plotWidth, xFor(end)));
    context.fillStyle = accent;
    context.globalAlpha = 0.16;
    context.fillRect(Math.min(x1, x2), padding.top, Math.abs(x2 - x1), plotHeight);
    context.globalAlpha = 1;
    context.strokeStyle = accent;
    context.lineWidth = 2;
    for (const x of [x1, x2]) {
      context.beginPath();
      context.moveTo(x, padding.top);
      context.lineTo(x, padding.top + plotHeight);
      context.stroke();
    }
  }
  const playheadX = xFor(props.state.playheadSample);
  if (playheadX >= padding.left - 1 && playheadX <= padding.left + plotWidth + 1) {
    context.strokeStyle = cssVar("--color-text", "#f2f4ed");
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(playheadX, padding.top);
    context.lineTo(playheadX, padding.top + plotHeight);
    context.stroke();
  }
}

function scheduleDraw(): void {
  if (typeof requestAnimationFrame !== "function") {
    drawHeatmap();
    drawOverlay();
    return;
  }
  if (frameHandle !== null) {
    return;
  }
  frameHandle = requestAnimationFrame(() => {
    frameHandle = null;
    drawHeatmap();
    drawOverlay();
  });
}

function pointerSample(clientX: number): { sample: number; ratio: number } {
  const rect = wrapper.value?.getBoundingClientRect();
  if (!rect) {
    return { sample: 0, ratio: 0 };
  }
  const paddingLeft = SPECTROGRAM_PADDING.left;
  const plotWidth = Math.max(1, rect.width - paddingLeft - SPECTROGRAM_PADDING.right);
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left - paddingLeft) / plotWidth));
  const range = visibleRange.value;
  const sample = range.startSample + ratio * (range.endSample - range.startSample);
  return { sample: Math.round(sample), ratio };
}

function hoverReadout(event: PointerEvent): string {
  const data = props.data;
  const rect = wrapper.value?.getBoundingClientRect();
  if (!data || !rect) {
    return "";
  }
  const { sample } = pointerSample(event.clientX);
  const frame = Math.max(
    0,
    Math.min(data.frameCount - 1, Math.floor((sample - data.startSample) / Math.max(1, data.hopSize))),
  );
  const padding = SPECTROGRAM_PADDING;
  const plotHeight = Math.max(1, rect.height - padding.top - padding.bottom);
  const ratio = 1 - Math.max(0, Math.min(1, (event.clientY - rect.top - padding.top) / plotHeight));
  const maxHz = Math.min(20000, props.sampleRate / 2);
  const log = props.state.spectrogram.freqScale === "log";
  const hz = log ? 20 * Math.pow(maxHz / 20, ratio) : ratio * maxHz;
  const bin = Math.max(0, Math.min(data.binCount - 1, Math.round((hz / (props.sampleRate / 2)) * (data.binCount - 1))));
  const db = cellDb(data, frame, bin);
  return `${formatTime(sample, props.sampleRate)} · ${formatHz(hz)} · ${db.toFixed(1)} dBFS`;
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) {
    return;
  }
  const { sample } = pointerSample(event.clientX);
  keyboard.reset();
  dragging = true;
  dragStart = sample;
  dragAnchor = sample;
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

function onPointerMove(event: PointerEvent): void {
  hover.value = hoverReadout(event);
  if (!dragging) {
    return;
  }
  const { sample } = pointerSample(event.clientX);
  if (shiftExtend) {
    if (sample >= dragAnchor) {
      emit("select", Math.min(dragBaseStart, dragAnchor), sample);
    } else {
      emit("select", sample, Math.max(dragBaseEnd, dragAnchor));
    }
    return;
  }
  emit("select", Math.min(dragStart, sample), Math.max(dragStart, sample));
}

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

function measure(): void {
  const element = wrapper.value;
  if (!element) {
    return;
  }
  width.value = Math.max(1, element.clientWidth);
  height.value = Math.max(1, element.clientHeight);
  scheduleDraw();
}

onMounted(() => {
  markOnce("audiolens:spectrogram-mount");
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
  if (frameHandle !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frameHandle);
    frameHandle = null;
  }
  releaseMarks(["audiolens:spectrogram-mount", "audiolens:spectrogram-first-frame"]);
});

watch(
  () =>
    [
      props.data,
      props.sampleRate,
      props.state.zoom,
      props.state.scrollPx,
      props.state.spectrogram.minDb,
      props.state.spectrogram.maxDb,
      props.state.spectrogram.colorMap,
      props.state.spectrogram.freqScale,
    ] as const,
  () => scheduleDraw(),
);

watch(
  () => [props.state.playheadSample, props.state.selectionStartSample, props.state.selectionEndSample] as const,
  () => drawOverlay(),
);
useInk(() => {
  drawHeatmap();
  drawOverlay();
});
const keyboard = timeSelection(
  () => props.state,
  () => props.totalSamples,
  () => visibleRange.value.endSample - visibleRange.value.startSample,
  (n) => emit("seek", n),
  (a, b) => emit("select", a, b),
);
const onKeyDown = keyboard.key;
function onDoubleClick() {
  emit(
    "select",
    0,
    hasSelection(props.state.selectionStartSample, props.state.selectionEndSample) ? 0 : props.totalSamples,
  );
}
</script>

<template>
  <section class="spectrogram" :aria-label="props.title">
    <div class="spectrogram__header">
      <h3 class="spectrogram__title">{{ props.title }}</h3>
      <button
        v-if="band"
        class="spectrogram__flag"
        type="button"
        :aria-pressed="showBand"
        @click="showBand = !showBand"
      >
        {{ t(`diagnosis.${band.code}.title`) }} · {{ band.label }}
      </button>
      <span class="spectrogram__readout">{{ hover }}</span>
    </div>
    <div
      ref="wrapper"
      class="spectrogram__stage"
      role="application"
      tabindex="0"
      :aria-label="summary"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @wheel="onWheel"
      @dblclick="onDoubleClick"
      @keydown="onKeyDown"
    >
      <canvas ref="canvas" class="spectrogram__canvas" aria-hidden="true" />
      <span v-if="band && showBand" aria-hidden="true" class="spectrogram__flag-range" :style="band.style"></span>
      <canvas ref="overlay" class="spectrogram__canvas spectrogram__canvas--overlay" aria-hidden="true" />
    </div>
    <p class="visually-hidden" data-testid="spectrogram-summary">{{ summary }}</p>
  </section>
</template>
