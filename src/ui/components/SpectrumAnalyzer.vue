<script setup lang="ts">
import { useInk } from "../display/ink";
/**
 * 频谱分析器：dB vs Hz，对数/线性频率轴，原声/处理后叠加与峰值标记。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { formatHz, type FrequencyScale } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";
import { ANALYZER_PADDING } from "../display/padding";

const props = defineProps<{
  title: string;
  original: readonly number[] | null;
  processed?: readonly number[] | null;
  fftSize: number;
  sampleRate: number;
  freqScale: FrequencyScale;
  minDb?: number;
  maxDb?: number;
  playheadLabel?: string;
}>();

const wrapper = ref<HTMLDivElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const hover = ref<string>("");
const width = ref(480);
const height = ref(160);
let resizeObserver: ResizeObserver | null = null;

const minDb = computed<number>(() => props.minDb ?? -100);
const maxDb = computed<number>(() => props.maxDb ?? 0);
const maxHz = computed<number>(() => Math.min(20000, props.sampleRate / 2));

const summary = computed<string>(() => {
  const values = props.processed ?? props.original;
  if (!values || values.length === 0) {
    return t("analyzer.empty");
  }
  let peakBin = 0;
  for (let i = 1; i < values.length; i += 1) {
    if ((values[i] ?? -Infinity) > (values[peakBin] ?? -Infinity)) {
      peakBin = i;
    }
  }
  const hz = (peakBin / (props.fftSize / 2)) * (props.sampleRate / 2);
  return t("visual.summary.spectrum")
    .replace("{fft}", String(props.fftSize))
    .replace("{peak}", formatHz(hz))
    .replace("{db}", (values[peakBin] ?? 0).toFixed(1));
});

/**
 * 读取主题色。
 *
 * @param name 变量名
 * @param fallback 回退
 * @returns 颜色
 */
function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") {
    return fallback;
  }
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value.length > 0 ? value : fallback;
}

/**
 * 频率映射到比例。
 *
 * @param hz 频率
 * @returns 0–1
 */
function ratioForHz(hz: number): number {
  const max = maxHz.value;
  if (max <= 0) {
    return 0;
  }
  if (props.freqScale === "log") {
    const min = 20;
    return Math.log(Math.max(min, Math.min(max, hz)) / min) / Math.log(max / min);
  }
  return Math.max(0, Math.min(1, hz / max));
}

/**
 * 比例映射到频率。
 *
 * @param ratio 0–1
 * @returns Hz
 */
function hzForRatio(ratio: number): number {
  const max = maxHz.value;
  if (props.freqScale === "log") {
    return 20 * Math.pow(max / 20, Math.max(0, Math.min(1, ratio)));
  }
  return Math.max(0, Math.min(1, ratio)) * max;
}

/**
 * 绘制频谱。
 */
function draw(): void {
  const element = canvas.value;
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
  const padding = ANALYZER_PADDING;
  const plotWidth = Math.max(1, cssWidth - padding.left - padding.right);
  const plotHeight = Math.max(1, cssHeight - padding.top - padding.bottom);
  const textColor = cssVar("--color-text-muted", "#a6b9ba");
  const borderColor = cssVar("--color-border-subtle", "#25373a");
  context.font = "10px system-ui, sans-serif";
  context.fillStyle = textColor;
  for (let db = maxDb.value; db >= minDb.value; db -= 20) {
    const y = padding.top + ((maxDb.value - db) / Math.max(1, maxDb.value - minDb.value)) * plotHeight;
    context.strokeStyle = borderColor;
    context.globalAlpha = 0.6;
    context.beginPath();
    context.moveTo(padding.left, y);
    context.lineTo(padding.left + plotWidth, y);
    context.stroke();
    context.globalAlpha = 1;
    context.fillText(`${db}`, 2, Math.max(9, y + 3));
  }
  const ticks = props.freqScale === "log" ? [20, 100, 500, 1000, 5000, 10000, 20000] : [0, 5000, 10000, 15000, 20000];
  for (const hz of ticks) {
    if (hz > maxHz.value) {
      continue;
    }
    const x = padding.left + ratioForHz(hz) * plotWidth;
    context.strokeStyle = borderColor;
    context.globalAlpha = 0.5;
    context.beginPath();
    context.moveTo(x, padding.top);
    context.lineTo(x, padding.top + plotHeight);
    context.stroke();
    context.globalAlpha = 1;
    context.fillText(formatHz(hz), Math.min(x + 2, cssWidth - 46), cssHeight - 4);
  }
  const drawSeries = (values: readonly number[], color: string, lineWidth: number): void => {
    context.strokeStyle = color;
    context.lineWidth = lineWidth;
    context.beginPath();
    let started = false;
    const bins = values.length;
    for (let x = 0; x < plotWidth; x += 1) {
      const ratio = x / Math.max(1, plotWidth - 1);
      const hz = hzForRatio(ratio);
      const bin = Math.max(0, Math.min(bins - 1, Math.round((hz / maxHz.value) * (bins - 1))));
      const db = values[bin] ?? minDb.value;
      const y = padding.top + ((maxDb.value - db) / Math.max(1, maxDb.value - minDb.value)) * plotHeight;
      if (!started) {
        context.moveTo(padding.left + x, y);
        started = true;
      } else {
        context.lineTo(padding.left + x, y);
      }
    }
    context.stroke();
  };
  if (props.original && props.original.length > 0) {
    drawSeries(props.original, cssVar("--color-signal-original", "#97c9fa"), 1.5);
  }
  if (props.processed && props.processed.length > 0) {
    drawSeries(props.processed, cssVar("--color-signal-processed", "#ffb679"), 1.8);
    const values = props.processed;
    let peakBin = 0;
    for (let i = 1; i < values.length; i += 1) {
      if ((values[i] ?? -Infinity) > (values[peakBin] ?? -Infinity)) {
        peakBin = i;
      }
    }
    const hz = (peakBin / Math.max(1, props.fftSize / 2)) * (props.sampleRate / 2);
    const x = padding.left + ratioForHz(hz) * plotWidth;
    const y =
      padding.top +
      ((maxDb.value - (values[peakBin] ?? minDb.value)) / Math.max(1, maxDb.value - minDb.value)) * plotHeight;
    context.fillStyle = cssVar("--color-signal-processed", "#ffb679");
    context.beginPath();
    context.arc(x, y, 3, 0, Math.PI * 2);
    context.fill();
    context.fillText(`${t("analyzer.peak")} ${formatHz(hz)}`, Math.min(x + 6, cssWidth - 70), Math.max(12, y - 6));
  }
}

/**
 * 调度绘制。
 */
function scheduleDraw(): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(draw);
  } else {
    draw();
  }
}

/**
 * 悬停读数。
 *
 * @param event 指针事件
 */
function onHover(event: PointerEvent): void {
  const rect = wrapper.value?.getBoundingClientRect();
  const values = props.processed ?? props.original;
  if (!rect || !values || values.length === 0) {
    hover.value = "";
    return;
  }
  const paddingLeft = ANALYZER_PADDING.left;
  const plotWidth = Math.max(1, rect.width - paddingLeft - ANALYZER_PADDING.right);
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left - paddingLeft) / plotWidth));
  const hz = hzForRatio(ratio);
  const bin = Math.max(0, Math.min(values.length - 1, Math.round((hz / maxHz.value) * (values.length - 1))));
  hover.value = `${formatHz(hz)} · ${(values[bin] ?? minDb.value).toFixed(1)} dBFS`;
}

/**
 * 尺寸同步。
 */
function measure(): void {
  const element = wrapper.value;
  if (!element) {
    return;
  }
  width.value = Math.max(1, element.clientWidth);
  height.value = Math.max(1, element.clientHeight);
  draw();
}

onMounted(() => {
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
});

watch(
  () => [props.original, props.processed, props.freqScale, props.sampleRate] as const,
  () => scheduleDraw(),
  { deep: true },
);
useInk(() => {
  draw();
});
</script>

<template>
  <section class="analyzer" aria-labelledby="analyzer-title">
    <div class="analyzer__header">
      <h3 id="analyzer-title" class="analyzer__title">{{ props.title }}</h3>
      <span class="analyzer__readout">{{ hover || props.playheadLabel || "—" }}</span>
    </div>
    <div ref="wrapper" class="analyzer__stage" @pointermove="onHover" @pointerleave="hover = ''">
      <canvas ref="canvas" class="analyzer__canvas" role="img" :aria-label="summary" />
    </div>
    <p class="visually-hidden" data-testid="analyzer-summary">{{ summary }}</p>
  </section>
</template>
