<script setup lang="ts">
/**
 * 17 段编辑器：用竖向柱状滑块调整每段数值，替换 17 个数字输入框。
 *
 * 每列是一个 role="slider" 的可聚焦单元，支持拖拽、键盘与双击复位；
 * 数值变化时整组发出 update:modelValue。
 */
import { computed, ref, onMounted, onBeforeUnmount } from "vue";
import { BAND_COUNT, BAND_EDGES_HZ } from "../../core/dsp/bands";
import { formatHz } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    /** 17 段当前值。 */
    modelValue: readonly number[];
    /** 下限。 */
    min: number;
    /** 上限。 */
    max: number;
    /** 单位。 */
    unit: string;
    /** 参数名。 */
    label: string;
    /** 17 段默认值。 */
    defaultValue: readonly number[];
    /** 整体禁用。 */
    disabled?: boolean;
    /** 可编辑的段数（从第 1 段起）。 */
    editableCount?: number;
  }>(),
  { disabled: false, editableCount: BAND_COUNT },
);

const emit = defineEmits<{
  "update:modelValue": [value: number[]];
  commit: [];
  reset: [];
}>();

/** 拖拽满量程所需像素。 */
const DRAG_RANGE = 120;

/** 精细模式倍率。 */
const FINE_FACTOR = 0.2;

/** 步长：量程的 1%，量化到 0.1。 */
const step = computed<number>(() => Math.max(0.1, Math.round(((props.max - props.min) / 100) * 10) / 10));

/** 零线位置：双极性取中点，否则取下限。 */
const zero = computed<number>(() => (props.min < 0 && props.max > 0 ? 0 : props.min));

/** 各段中心频率，用于提示与无障碍名。 */
const centers = computed<readonly string[]>(() =>
  Array.from({ length: BAND_COUNT }, (_, index) => {
    const low = BAND_EDGES_HZ[index];
    const high = BAND_EDGES_HZ[index + 1];
    if (low === undefined || high === undefined) {
      return "";
    }
    return formatHz(Math.sqrt(low * high));
  }),
);

const groupLabel = computed<string>(() => t("primitives.bandGroup").replace("{label}", props.label));

const drag = ref<{ index: number; startY: number; startValue: number; pointerId: number } | null>(null);

/**
 * 限制到区间。
 *
 * @param value 数值
 * @returns 限制后的数值
 */
function clampValue(value: number): number {
  return Math.min(props.max, Math.max(props.min, value));
}

/**
 * 量化到步长。
 *
 * @param value 数值
 * @returns 量化后的数值
 */
function quantize(value: number): number {
  const steps = Math.round((clampValue(value) - props.min) / step.value);
  return Number((props.min + steps * step.value).toFixed(6));
}

/**
 * 读取某段当前值。
 *
 * @param index 段序号（从 0 起）
 * @returns 当前值
 */
function valueAt(index: number): number {
  return props.modelValue[index] ?? props.min;
}

/**
 * 判断某段是否可编辑。
 *
 * @param index 段序号（从 0 起）
 * @returns 是否可编辑
 */
function isEditable(index: number): boolean {
  return !props.disabled && index < props.editableCount;
}

/**
 * 数值转百分比位置。
 *
 * @param value 数值
 * @returns 0–1
 */
function ratioOf(value: number): number {
  const span = props.max - props.min;
  if (span <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, (value - props.min) / span));
}

/**
 * 计算填充块样式。
 *
 * @param index 段序号
 * @returns 样式
 */
function fillStyle(index: number): Record<string, string> {
  const value = valueAt(index);
  const zeroRatio = ratioOf(zero.value);
  const valueRatio = ratioOf(value);
  const top = Math.max(valueRatio, zeroRatio);
  const bottom = Math.min(valueRatio, zeroRatio);
  return {
    top: `${((1 - top) * 100).toFixed(2)}%`,
    height: `${Math.max(0, (top - bottom) * 100).toFixed(2)}%`,
  };
}

/**
 * 计算帽线样式。
 *
 * @param index 段序号
 * @returns 样式
 */
function capStyle(index: number): Record<string, string> {
  return { top: `calc(${((1 - ratioOf(valueAt(index))) * 100).toFixed(2)}% - 1px)` };
}

/**
 * 设置某段数值并发出整组更新。
 *
 * @param index 段序号
 * @param next 目标值
 * @param exact 为真时不做步长量化（用于恢复默认值与边界值）
 */
function setIndex(index: number, next: number, exact = false): void {
  if (!isEditable(index)) {
    return;
  }
  const values = Array.from({ length: BAND_COUNT }, (_, position) => valueAt(position));
  let value = exact ? Number(clampValue(next).toFixed(6)) : quantize(next);
  if (props.editableCount === 3 && props.unit === "Hz") {
    const lower = index > 0 ? valueAt(index - 1) + 1 : 1;
    const upper = index < 2 ? valueAt(index + 1) - 1 : props.max;
    value = Math.min(upper, Math.max(lower, value));
  }
  values[index] = value;
  emit("update:modelValue", values);
}

/**
 * 某段的无障碍名。
 *
 * @param index 段序号
 * @returns 文本
 */
function cellLabel(index: number): string {
  const base = t("primitives.bandItem").replace("{index}", String(index + 1));
  const center = props.editableCount === 3 ? undefined : centers.value[index];
  return center ? `${base} · ${center}` : base;
}

/**
 * 指针按下开始拖拽。
 *
 * @param event 指针事件
 * @param index 段序号
 */
function onPointerDown(event: PointerEvent, index: number): void {
  if (!isEditable(index) || event.button !== 0) {
    return;
  }
  selected.value = index;
  const target = event.currentTarget;
  if (target instanceof HTMLElement && typeof target.setPointerCapture === "function") {
    target.setPointerCapture(event.pointerId);
  }
  drag.value = { index, startY: event.clientY, startValue: valueAt(index), pointerId: event.pointerId };
}

/**
 * 指针移动更新数值。
 *
 * @param event 指针事件
 */
function onPointerMove(event: PointerEvent): void {
  const state = drag.value;
  if (!state || state.pointerId !== event.pointerId) {
    return;
  }
  const delta = ((state.startY - event.clientY) / DRAG_RANGE) * (props.max - props.min);
  setIndex(state.index, state.startValue + delta * (event.shiftKey ? FINE_FACTOR : 1));
}

/**
 * 指针抬起结束拖拽。
 */
function onPointerUp(): void {
  if (drag.value) {
    drag.value = null;
    emit("commit");
  }
}

/**
 * 键盘调整。
 *
 * @param event 键盘事件
 * @param index 段序号
 */
function onKeyDown(event: KeyboardEvent, index: number): void {
  if (!isEditable(index)) {
    return;
  }
  const current = valueAt(index);
  const fine = event.shiftKey ? step.value * 10 : step.value;
  let next: number | null = null;
  if (event.key === "ArrowUp" || event.key === "ArrowRight") {
    next = current + step.value;
  } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
    next = current - step.value;
  } else if (event.key === "PageUp") {
    next = current + fine * 10;
  } else if (event.key === "PageDown") {
    next = current - fine * 10;
  } else if (event.key === "Home") {
    next = props.min;
  } else if (event.key === "End") {
    next = props.max;
  }
  if (next === null) {
    return;
  }
  event.preventDefault();
  setIndex(index, next, event.key === "Home" || event.key === "End");
  emit("commit");
}

/**
 * 双击单列恢复该项默认值。
 *
 * @param index 段序号
 */
function onDoubleClick(index: number): void {
  const fallback = props.defaultValue[index];
  if (fallback === undefined || !isEditable(index)) {
    return;
  }
  setIndex(index, fallback, true);
  emit("commit");
}
const grid = ref<HTMLElement | null>(null);
const selected = ref(0);
const pageSize = ref(BAND_COUNT as number);
const start = computed(() => Math.floor(selected.value / pageSize.value) * pageSize.value);
const shown = (i: number) => i >= start.value && i < start.value + pageSize.value;
const points = computed(() => props.modelValue.map((v, i) => [i * 10, 28 - ratioOf(v) * 26].join(",")).join(" "));
let observer: ResizeObserver | undefined,
  frame = 0;
function measure() {
  const width = grid.value?.clientWidth ?? 0;
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer:coarse)").matches;
  if (width) pageSize.value = Math.min(BAND_COUNT, Math.max(1, Math.floor((width + 4) / (coarse ? 48 : 28))));
}
onMounted(() => {
  measure();
  if (typeof ResizeObserver === "undefined" || !grid.value) return;
  observer = new ResizeObserver(() => {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
  });
  observer.observe(grid.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  if (frame) cancelAnimationFrame(frame);
});
function precise(event: Event) {
  const el = event.target as HTMLInputElement;
  const n = el.valueAsNumber;
  if (Number.isFinite(n)) {
    setIndex(selected.value, n, true);
    emit("commit");
  }
  el.value = String(valueAt(selected.value));
}
</script>

<template>
  <div class="al-band" role="group" :aria-label="groupLabel">
    <div class="al-band__head">
      <span class="al-band__title">{{ props.label }}</span>
      <span class="al-band__unit">{{ props.unit }}</span>
      <button type="button" class="al-band__reset" :disabled="props.disabled" @click="emit('reset')">
        {{ t("primitives.bandResetAll") }}
      </button>
    </div>
    <svg
      v-if="pageSize < BAND_COUNT"
      aria-hidden="true"
      viewBox="-2 0 164 30"
      class="al-band__overview"
      preserveAspectRatio="none"
    >
      <polyline :points="points" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" />
    </svg>
    <div
      ref="grid"
      class="al-band__grid"
      :style="{ gridTemplateColumns: 'repeat(' + Math.min(pageSize, BAND_COUNT - start) + ',minmax(0,1fr))' }"
    >
      <div
        v-for="index in BAND_COUNT"
        v-show="shown(index - 1)"
        :key="index"
        class="al-band__cell"
        :class="{ 'al-band__cell--disabled': !isEditable(index - 1) }"
        role="slider"
        :tabindex="isEditable(index - 1) && shown(index - 1) ? 0 : -1"
        :data-band-index="index"
        :aria-label="cellLabel(index - 1)"
        :aria-valuemin="props.min"
        :aria-valuemax="props.max"
        :aria-valuenow="valueAt(index - 1)"
        :aria-valuetext="`${valueAt(index - 1)} ${props.unit}`"
        v-bind="isEditable(index - 1) ? {} : { 'aria-disabled': 'true' }"
        :title="cellLabel(index - 1)"
        @focus="selected = index - 1"
        @pointerdown="onPointerDown($event, index - 1)"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @keydown="onKeyDown($event, index - 1)"
        @dblclick="onDoubleClick(index - 1)"
      >
        <div class="al-band__track">
          <div
            class="al-band__fill"
            :class="{ 'al-band__fill--neg': valueAt(index - 1) < zero }"
            :style="fillStyle(index - 1)"
          ></div>
          <div class="al-band__cap" :style="capStyle(index - 1)"></div>
        </div>
        <span class="al-band__index">{{ index }}</span>
      </div>
    </div>
    <div class="band-detail">
      <button
        v-if="pageSize < BAND_COUNT"
        type="button"
        :disabled="!start"
        @click="selected = Math.max(0, start - pageSize)"
      >
        {{ t("ink.previous") }}
      </button>
      <select v-model.number="selected" :aria-label="t('ink.focus')" :disabled="props.disabled">
        <option v-for="i in props.editableCount" :key="i" :value="i - 1">{{ cellLabel(i - 1) }}</option>
      </select>
      <button
        v-if="pageSize < BAND_COUNT"
        type="button"
        :disabled="start + pageSize >= props.editableCount"
        @click="selected = start + pageSize"
      >
        {{ t("ink.next") }}
      </button>
      <input
        type="number"
        step="any"
        :min="min"
        :max="max"
        :disabled="!isEditable(selected)"
        :value="valueAt(selected)"
        :aria-label="label + t('ink.exact')"
        @change="precise"
        @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
        @keydown.esc.stop="($event.target as HTMLInputElement).value = String(valueAt(selected))"
      />
      <span>{{ unit }}</span>
      <button type="button" :disabled="!isEditable(selected)" @click="onDoubleClick(selected)">
        {{ t("ink.resetBand") }}
      </button>
    </div>
  </div>
</template>
