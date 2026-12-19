<script setup lang="ts">
import { useInk } from "../display/ink";
/**
 * 17 段频谱 Canvas：配色取自信号令牌，同时提供隐藏数据表供读屏使用。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { BAND_COUNT, BAND_EDGES_HZ } from "../../core/dsp/bands";
import { t } from "../i18n/zh-CN";
import type { SpectrumSeries } from "../types";
import Panel from "../primitives/Panel.vue";

const props = defineProps<{
  title: string;
  series: readonly SpectrumSeries[];
  spotlight?: { low: number; high: number; label: string } | null;
}>();

/** 无布局尺寸时的回退画布尺寸（CSS 像素）。 */
const canvasWidth = 640;
const canvasHeight = 280;

/** 序列类型到信号令牌。 */
const TONE_TOKENS: Readonly<Record<SpectrumSeries["tone"], { token: string; fallback: string }>> = {
  measured: { token: "--color-signal-original", fallback: "#97c9fa" },
  reference: { token: "--color-signal-diff", fallback: "#d3b8ff" },
  before: { token: "--color-signal-original", fallback: "#97c9fa" },
  after: { token: "--color-signal-processed", fallback: "#ffb679" },
};

const canvas = ref<HTMLCanvasElement | null>(null);
let bounds: DOMRectReadOnly | undefined;
const selected = ref(0);
const padding = { left: 45, right: 17, top: 15, bottom: 27 };
const legend = computed<readonly SpectrumSeries[]>(() => props.series);
const measured = computed(() => props.series.find((item) => item.tone === "measured")?.values);
const reference = computed(() => props.series.find((item) => item.tone === "reference")?.values);
const inspectable = computed(() => measured.value?.length === BAND_COUNT && reference.value?.length === BAND_COUNT);

// 图中每段等宽，区间边界在所属频段内部按比例定位。
function position(hz: number): number {
  const end = BAND_EDGES_HZ.findIndex((edge) => edge >= hz);
  if (end < 0) return 100;
  const a = BAND_EDGES_HZ[end - 1];
  const b = BAND_EDGES_HZ[end];
  if (a === undefined || b === undefined || b <= a) return 0;
  return ((end - 1 + (hz - a) / (b - a)) / BAND_COUNT) * 100;
}

const windowStyle = computed(() => {
  const range = props.spotlight;
  if (!range || !inspectable.value || range.low >= range.high) return null;
  return {
    left: `${position(range.low)}%`,
    right: `${100 - position(range.high)}%`,
    top: `${padding.top}px`,
    bottom: `${padding.bottom}px`,
  };
});

function bandLabel(index: number): string {
  return `${BAND_EDGES_HZ[index]}–${BAND_EDGES_HZ[index + 1]} Hz`;
}

// 游标和像素柱都取自同一对频段，读数不经过屏幕坐标反算。
const reading = computed(() => {
  const a = measured.value?.[selected.value];
  const b = reference.value?.[selected.value];
  if (a === undefined || b === undefined) return "";
  const delta = a - b;
  return `${bandLabel(selected.value)}  ${delta > 0 ? "+" : ""}${delta.toFixed(2)} dB`;
});

function inspect(event: PointerEvent): void {
  if (!(event.currentTarget instanceof HTMLInputElement) || event.buttons || event.pointerType === "touch") return;
  const rect = event.currentTarget.getBoundingClientRect();
  if (rect.width > 0) {
    const band = Math.floor(((event.clientX - rect.left) / rect.width) * BAND_COUNT);
    selected.value = Math.max(0, Math.min(BAND_COUNT - 1, band));
  }
}

/**
 * 读取设计令牌色；取不到时回退到文档里的暗色值。
 *
 * @param token 令牌名
 * @param fallback 回退色
 * @returns 可用于 Canvas 的颜色
 */
function tokenColor(token: string, fallback: string): string {
  if (typeof window === "undefined") {
    return fallback;
  }
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  return value.length > 0 ? value : fallback;
}

/**
 * 序列颜色。
 *
 * @param tone 序列类型
 * @returns 颜色
 */
function seriesColor(tone: SpectrumSeries["tone"]): string {
  const entry = TONE_TOKENS[tone];
  return tokenColor(entry.token, entry.fallback);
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
  const width = Math.round(bounds?.width ?? element.clientWidth) || canvasWidth;
  const height = Math.round(bounds?.height ?? element.clientHeight) || canvasHeight;
  // 先取齐颜色，再调整画布，避免在同一帧内写入尺寸后强制读取布局。
  const borderColor = tokenColor("--color-border-subtle", "#25373a");
  const axisColor = tokenColor("--color-text-muted", "#a6b9ba");
  const colors = props.series.map((item) => seriesColor(item.tone));
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  element.width = Math.round(width * scale);
  element.height = Math.round(height * scale);
  if (scale !== 1) context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  const plotWidth = Math.max(1, width - padding.left - padding.right);
  const plotHeight = Math.max(1, height - padding.top - padding.bottom);
  let min = 0;
  let max = 0;
  for (const item of props.series) {
    for (const value of item.values) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  if (max - min < 1) {
    max = min + 1;
  }
  const toY = (value: number): number => padding.top + ((max - value) / (max - min)) * plotHeight;
  const pitch = plotWidth / BAND_COUNT;
  const toX = (index: number): number => padding.left + (index + 0.5) * pitch;

  context.strokeStyle = borderColor;
  context.lineWidth = 1;
  for (let step = 0; step <= 4; step += 1) {
    const value = min + ((max - min) * step) / 4;
    const y = toY(value);
    context.beginPath();
    context.moveTo(padding.left, y);
    context.lineTo(width - padding.right, y);
    context.stroke();
  }

  context.font = "12px Consolas, monospace";
  context.fillStyle = axisColor;
  context.fillText(`${max.toFixed(0)} dB`, 2, padding.top + 4);
  context.fillText(`${min.toFixed(0)} dB`, 2, height - padding.bottom);
  const ticks = width < 330 ? [0, 8, BAND_COUNT] : [0, 4, 8, 12, BAND_COUNT];
  context.textAlign = "center";
  for (const index of ticks) {
    const hz = BAND_EDGES_HZ[index];
    if (hz !== undefined) {
      const label = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      context.fillText(index === 0 ? `${label} Hz` : label, padding.left + pitch * index, height - 7);
    }
  }

  // 每列只填充实测与参考之间的差值，避免把绝对能量误画成偏差。
  if (inspectable.value) {
    const high = colors[props.series.findIndex((item) => item.tone === "measured")]!;
    const low = colors[props.series.findIndex((item) => item.tone === "reference")]!;
    context.globalAlpha = 0.48;
    measured.value?.forEach((value, index) => {
      const baseline = reference.value?.[index];
      if (baseline === undefined) return;
      const from = toY(Math.max(value, baseline));
      const to = toY(Math.min(value, baseline));
      context.fillStyle = value > baseline ? high : low;
      for (let y = from; y < to; y += 5) {
        context.fillRect(
          Math.round(toX(index) - pitch * 0.35),
          y,
          Math.max(1, Math.floor(pitch * 0.7)),
          Math.min(3, to - y),
        );
      }
    });
    context.globalAlpha = 1;
  }

  for (const [seriesIndex, item] of props.series.entries()) {
    context.strokeStyle = colors[seriesIndex]!;
    context.lineWidth = item.tone === "reference" ? 1.5 : 2.5;
    context.setLineDash(item.tone === "reference" ? [6, 4] : []);
    context.beginPath();
    item.values.forEach((value, index) => {
      const x = toX(index);
      const y = toY(value);
      if (index === 0) {
        context.moveTo(x, y);
      } else {
        context.lineTo(x, y);
      }
    });
    context.stroke();
    context.setLineDash([]);
    if (item.tone === "measured") {
      context.fillStyle = context.strokeStyle;
      item.values.forEach((value, i) => context.fillRect(Math.round(toX(i)) - 3, Math.round(toY(value)) - 3, 6, 6));
    }
  }
}

/**
 * 下一帧重绘。
 */
function scheduleDraw(): void {
  void nextTick(() => draw());
}

/**
 * 窗口尺寸变化重绘。
 */
function onResize(): void {
  draw();
}

let resizeObserver: ResizeObserver | undefined;
onMounted(() => {
  if (canvas.value && typeof ResizeObserver !== "undefined") {
    // 首次通知已经包含内容区尺寸，无需在结果页挂载时同步测量或重复绘图。
    resizeObserver = new ResizeObserver(([entry]) => {
      if (!entry || entry.target !== canvas.value) return;
      bounds = entry.contentRect;
      draw();
    });
    resizeObserver.observe(canvas.value);
  } else if (typeof window !== "undefined") {
    scheduleDraw();
    window.addEventListener("resize", onResize);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  if (typeof window !== "undefined") {
    window.removeEventListener("resize", onResize);
  }
});

watch(() => props.series, scheduleDraw, { deep: true });
useInk(() => {
  draw();
});
</script>

<template>
  <Panel :title="props.title" class="spectrum-panel">
    <template #actions>
      <span v-if="windowStyle && spotlight" class="spectrum-chart__band">{{ spotlight.label }}</span>
    </template>
    <div class="spectrum-chart" :style="{ '--plot-left': `${padding.left}px`, '--plot-right': `${padding.right}px` }">
      <div class="spectrum-chart__plot">
        <canvas
          ref="canvas"
          class="spectrum-chart__canvas"
          role="img"
          :aria-label="`${props.title}，${t('canvas.aria')}`"
        />
        <div v-if="inspectable" class="spectrum-chart__probe">
          <span v-if="windowStyle" aria-hidden="true" class="spectrum-chart__window" :style="windowStyle"></span>
          <input
            v-model.number="selected"
            type="range"
            min="0"
            :max="BAND_COUNT - 1"
            :aria-label="t('diagnosis.deviation')"
            :aria-valuetext="reading"
            @pointermove="inspect"
          />
          <i aria-hidden="true" :style="{ left: `${((selected + 0.5) / BAND_COUNT) * 100}%` }"></i>
        </div>
      </div>
      <ul class="spectrum-chart__legend">
        <li v-for="item in legend" :key="item.label" class="spectrum-chart__legend-item">
          <span class="spectrum-chart__swatch" :class="`spectrum-chart__swatch--${item.tone}`" aria-hidden="true" />
          <span>{{ item.label }}</span>
        </li>
        <li v-if="inspectable" class="spectrum-chart__reading">{{ reading }}</li>
      </ul>
      <table class="visually-hidden">
        <caption>
          {{
            props.title
          }}
        </caption>
        <thead>
          <tr>
            <th scope="col">{{ t("diagnosis.band") }}</th>
            <th v-for="item in props.series" :key="item.label" scope="col">
              {{ item.label }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="index in BAND_COUNT" :key="index">
            <th scope="row">{{ bandLabel(index - 1) }}</th>
            <td v-for="item in props.series" :key="item.label">
              {{ item.values[index - 1]?.toFixed(1) ?? "—" }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </Panel>
</template>
