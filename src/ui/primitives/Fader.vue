<script setup lang="ts">
/**
 * 推子：竖向（机架内混音比例）或横向（传输条音量），支持拖拽、键盘、数值编辑与双击复位。
 */
import { computed, nextTick, ref, type CSSProperties } from "vue";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    /** 当前值。 */
    modelValue: number;
    /** 最小值。 */
    min: number;
    /** 最大值。 */
    max: number;
    /** 步长；缺省为 (max - min) / 100。 */
    step?: number;
    /** 双击 / Backspace 复位时使用的默认值。 */
    defaultValue: number;
    /** 单位。 */
    unit: string;
    /** 标签与可访问名称。 */
    label: string;
    /** 方向。 */
    orientation?: "vertical" | "horizontal";
    /** 读数替代文案（如「−12.0 dB」「−∞」）；提供时优先于数值读数。 */
    displayValue?: string;
    /** 是否禁用。 */
    disabled?: boolean;
    /** 是否非法。 */
    invalid?: boolean;
    /** 是否已修改（读数下方显示来源圆点）。 */
    modified?: boolean;
    /** 参数来源。 */
    source?: "default" | "derived" | "model" | "user";
    /** 错误文本 id；invalid 时挂到 aria-describedby。 */
    errorId?: string;
  }>(),
  { orientation: "vertical", disabled: false, invalid: false, modified: false, source: "default" },
);

const emit = defineEmits<{
  "update:modelValue": [value: number];
  commit: [];
  reset: [];
}>();

/** 竖推子刻度比例。 */
const TICKS: readonly number[] = [0, 0.25, 0.5, 0.75, 1];
/** 中点刻度下标（双极性时标为 0 位）。 */
const ZERO_TICK_INDEX = 2;
/** 竖推子与横推子的拖拽行程（像素）。 */
const VERTICAL_RANGE = 96;
const HORIZONTAL_RANGE = 120;

const dragging = ref(false);
const editing = ref(false);
const sliderRef = ref<HTMLElement | null>(null);
const editorRef = ref<HTMLInputElement | null>(null);
let pointerId: number | null = null;
let lastPosition = 0;
let dragRatio = 0;
let dragDirty = false;

/** 步长：缺省取 (max - min) / 100。 */
const stepSize = computed<number>(() => {
  const step = props.step ?? (props.max - props.min) / 100;
  return step > 0 ? step : 1;
});
/** 是否对数映射：Hz 单位且跨度 ≥ 100 倍。 */
const logarithmic = computed<boolean>(() => props.unit === "Hz" && props.min > 0 && props.max / props.min >= 100);
/** 是否双极性：区间跨越 0。 */
const bipolar = computed<boolean>(() => props.min < 0 && props.max > 0);
/** 是否竖向。 */
const vertical = computed<boolean>(() => props.orientation === "vertical");
/** 拖拽行程（像素）。 */
const dragRange = computed<number>(() => (vertical.value ? VERTICAL_RANGE : HORIZONTAL_RANGE));

/** 限制到 [min, max]。 */
function clamp(value: number): number {
  return Math.min(props.max, Math.max(props.min, value));
}

/**
 * 量化到步长并去浮点噪声。
 *
 * @param value 数值
 * @returns 量化后的值
 */
function quantize(value: number): number {
  const snapped = props.min + Math.round((value - props.min) / stepSize.value) * stepSize.value;
  return Number(clamp(snapped).toFixed(6));
}

/**
 * 取值 → 归一化比例 t ∈ [0,1]。
 *
 * @param value 数值
 * @returns 归一化比例
 */
function ratioOf(value: number): number {
  const span = props.max - props.min;
  if (span <= 0) return 0;
  const current = clamp(value);
  if (logarithmic.value) return Math.log(current / props.min) / Math.log(props.max / props.min);
  return (current - props.min) / span;
}

/**
 * 归一化比例 → 取值。
 *
 * @param ratio 归一化比例
 * @returns 取值
 */
function valueFromRatio(ratio: number): number {
  const bounded = Math.min(1, Math.max(0, ratio));
  if (logarithmic.value) return props.min * Math.pow(props.max / props.min, bounded);
  return props.min + bounded * (props.max - props.min);
}

/** 数值读数：去浮点噪声。 */
const valueText = computed<string>(() => String(Number(props.modelValue.toFixed(6))));
/** 读数 + 单位。 */
const valueWithUnit = computed<string>(() => (props.unit ? `${valueText.value} ${props.unit}` : valueText.value));
/** 显示读数：displayValue 优先。 */
const readoutText = computed<string>(() => props.displayValue ?? valueText.value);
/** 读数下方是否追加单位：displayValue 已自带单位。 */
const showUnit = computed<boolean>(() => props.displayValue === undefined && props.unit !== "");

/** 根节点状态类。 */
const rootClasses = computed<Record<string, boolean>>(() => ({
  [`al-fader--${props.orientation}`]: true,
  "al-fader--disabled": props.disabled,
  "al-fader--invalid": props.invalid,
  "al-fader--modified": props.modified,
  "al-fader--dragging": dragging.value,
}));

/** 帽位置（CSS 自定义属性）。 */
const sliderStyle = computed<CSSProperties>(() => ({
  "--al-fader-ratio": String(Number(ratioOf(props.modelValue).toFixed(4))),
}));

/** slider 无障碍属性。 */
const sliderAttrs = computed<Record<string, string | number>>(() => {
  const attrs: Record<string, string | number> = {
    role: "slider",
    tabindex: props.disabled ? -1 : 0,
    "aria-label": props.label,
    "aria-orientation": props.orientation,
    "aria-valuemin": props.min,
    "aria-valuemax": props.max,
    "aria-valuenow": props.modelValue,
    "aria-valuetext": props.displayValue ?? valueWithUnit.value,
  };
  if (props.disabled) attrs["aria-disabled"] = "true";
  if (props.invalid) attrs["aria-invalid"] = "true";
  if (props.invalid && props.errorId) attrs["aria-describedby"] = props.errorId;
  return attrs;
});

/** 刻度样式。 */
function tickStyle(tick: number): CSSProperties {
  return { "--al-tick": String(tick) };
}

/**
 * 值变化时派发 update。
 *
 * @param next 目标值
 * @returns 是否发生变化
 */
function applyValue(next: number): boolean {
  if (next === props.modelValue) return false;
  emit("update:modelValue", next);
  return true;
}

/**
 * 指针按下：捕获指针并记录拖拽起点。
 *
 * @param event 指针事件
 */
function onPointerDown(event: PointerEvent): void {
  if (props.disabled || editing.value || event.button !== 0) return;
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  event.preventDefault();
  pointerId = event.pointerId;
  lastPosition = vertical.value ? event.clientY : event.clientX;
  dragRatio = ratioOf(props.modelValue);
  dragDirty = false;
  dragging.value = true;
  if (typeof target.setPointerCapture === "function") target.setPointerCapture(event.pointerId);
}

/**
 * 指针移动：竖向向上增大、横向向右增大。
 *
 * @param event 指针事件
 */
function onPointerMove(event: PointerEvent): void {
  if (!dragging.value || pointerId !== event.pointerId) return;
  const position = vertical.value ? event.clientY : event.clientX;
  const moved = vertical.value ? lastPosition - position : position - lastPosition;
  const delta = (moved / dragRange.value) * (event.shiftKey ? 0.2 : 1);
  lastPosition = position;
  dragRatio = Math.min(1, Math.max(0, dragRatio + delta));
  if (applyValue(quantize(valueFromRatio(dragRatio)))) dragDirty = true;
}

/**
 * 指针抬起或取消：释放捕获并结束拖拽。
 *
 * @param event 指针事件
 */
function onPointerEnd(event: PointerEvent): void {
  if (!dragging.value || pointerId !== event.pointerId) return;
  const target = event.currentTarget;
  if (
    target instanceof HTMLElement &&
    typeof target.hasPointerCapture === "function" &&
    typeof target.releasePointerCapture === "function" &&
    target.hasPointerCapture(event.pointerId)
  ) {
    target.releasePointerCapture(event.pointerId);
  }
  dragging.value = false;
  pointerId = null;
  if (dragDirty) {
    dragDirty = false;
    emit("commit");
  }
}

/**
 * 键盘：方向键 ±1 step、PageUp/PageDown ±10 step、Home/End 到边界、
 * Enter/Space 进入编辑、Backspace/Delete 复位。
 *
 * @param event 键盘事件
 */
function onKeyDown(event: KeyboardEvent): void {
  if (props.disabled) return;
  const step = stepSize.value;
  const key = event.key;
  let next: number;
  if (key === "ArrowUp" || key === "ArrowRight") next = quantize(props.modelValue + step);
  else if (key === "ArrowDown" || key === "ArrowLeft") next = quantize(props.modelValue - step);
  else if (key === "PageUp") next = quantize(props.modelValue + step * 10);
  else if (key === "PageDown") next = quantize(props.modelValue - step * 10);
  else if (key === "Home") next = props.min;
  else if (key === "End") next = props.max;
  else if (key === "Enter" || key === " ") {
    event.preventDefault();
    startEditing();
    return;
  } else if (key === "Backspace" || key === "Delete") {
    event.preventDefault();
    emit("reset");
    return;
  } else return;
  event.preventDefault();
  if (applyValue(next)) emit("commit");
}

/** 进入数值编辑。 */
function startEditing(): void {
  if (props.disabled || editing.value) return;
  editing.value = true;
  void nextTick(() => {
    editorRef.value?.focus();
    editorRef.value?.select();
  });
}

/** 提交编辑：量化 + clamp；空值或非数字按取消处理。 */
function commitEditing(): void {
  if (!editing.value) return;
  const raw = (editorRef.value?.value ?? valueText.value).trim();
  const parsed = Number(raw);
  editing.value = false;
  if (raw === "" || Number.isNaN(parsed)) return;
  if (applyValue(quantize(parsed))) emit("commit");
}

/**
 * 输入框键盘：Enter 提交、Esc 取消，焦点回到推子。
 *
 * @param event 键盘事件
 */
function onEditorKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Enter" && event.key !== "Escape") return;
  event.preventDefault();
  if (event.key === "Enter") commitEditing();
  else editing.value = false;
  sliderRef.value?.focus();
}

/** 双击复位。 */
function onDoubleClick(): void {
  if (!props.disabled) emit("reset");
}
</script>

<template>
  <div class="al-fader" :class="rootClasses">
    <div
      ref="sliderRef"
      class="al-fader__slider"
      v-bind="sliderAttrs"
      :style="sliderStyle"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerEnd"
      @pointercancel="onPointerEnd"
      @keydown="onKeyDown"
      @dblclick="onDoubleClick"
    >
      <span class="al-fader__track" aria-hidden="true" />
      <span class="al-fader__cap" aria-hidden="true" />
      <template v-if="vertical">
        <span
          v-for="(tick, index) in TICKS"
          :key="tick"
          class="al-fader__tick"
          :class="{ 'al-fader__tick--zero': bipolar && index === ZERO_TICK_INDEX }"
          :style="tickStyle(tick)"
          aria-hidden="true"
        />
      </template>
      <template v-else>
        <span class="al-fader__end al-fader__end--min">−∞</span>
        <span class="al-fader__end al-fader__end--max">0 dB</span>
      </template>
    </div>
    <div class="al-fader__value" @click="startEditing">
      <input
        v-if="editing"
        ref="editorRef"
        class="al-fader__input"
        type="number"
        :value="valueText"
        :min="props.min"
        :max="props.max"
        :step="stepSize"
        :aria-label="t('primitives.enterValue').replace('{label}', props.label)"
        @keydown="onEditorKeyDown"
        @blur="commitEditing"
      />
      <template v-else>
        <span class="al-fader__readout">{{ readoutText }}</span>
        <span v-if="showUnit" class="al-fader__unit">{{ props.unit }}</span>
        <span
          v-if="props.modified"
          class="al-fader__dot"
          :class="`al-fader__dot--${props.source}`"
          :title="t(`source.${props.source}`)"
        />
      </template>
    </div>
  </div>
</template>
