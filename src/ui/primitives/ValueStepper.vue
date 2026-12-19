<script setup lang="ts">
/**
 * 步进数值：− / + 按钮（按住连续步进）+ 数字输入框。
 */
import { computed, onBeforeUnmount, ref, watch, type CSSProperties } from "vue";
import Icon from "./Icon.vue";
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
    /** 默认值（由调用方用于复位）。 */
    defaultValue: number;
    /** 单位。 */
    unit: string;
    /** 标签与可访问名称。 */
    label: string;
    /** 是否禁用。 */
    disabled?: boolean;
    /** 是否非法。 */
    invalid?: boolean;
    /** 是否已修改（输入框下方显示来源圆点）。 */
    modified?: boolean;
    /** 参数来源。 */
    source?: "default" | "derived" | "model" | "user";
    /** 错误文本 id；invalid 时挂到 aria-describedby。 */
    errorId?: string;
  }>(),
  { disabled: false, invalid: false, modified: false, source: "default" },
);

const emit = defineEmits<{
  "update:modelValue": [value: number];
  commit: [];
}>();

/** 按住多久后开始连续步进（毫秒）。 */
const HOLD_DELAY = 400;
/** 连续步进间隔（毫秒）。 */
const HOLD_INTERVAL = 100;
/** 输入框最小宽度。 */
const MIN_WIDTH = 48;
/** 输入框最大宽度。 */
const MAX_WIDTH = 96;
/** 每个字符的宽度。 */
const CHAR_WIDTH = 9;

const draft = ref("");
const focused = ref(false);
let holdTimeout: ReturnType<typeof setTimeout> | null = null;
let holdInterval: ReturnType<typeof setInterval> | null = null;
let pressDirty = false;

/** 步长：缺省取 (max - min) / 100。 */
const stepSize = computed<number>(() => {
  const fallback = (props.max - props.min) / 100;
  const step = props.step ?? fallback;
  return step > 0 ? step : 1;
});

/**
 * 限制到 [min, max]。
 *
 * @param value 数值
 * @returns 限制后的值
 */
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
 * 读数文本：去浮点噪声。
 *
 * @param value 数值
 * @returns 文本
 */
function formatText(value: number): string {
  return String(Number(value.toFixed(6)));
}

/** 是否已到最小值。 */
const atMin = computed<boolean>(() => props.modelValue <= props.min);
/** 是否已到最大值。 */
const atMax = computed<boolean>(() => props.modelValue >= props.max);
/** 输入框可访问名称。 */
const inputLabel = computed<string>(() => t("primitives.enterValue").replace("{label}", props.label));
/** 减小按钮可访问名称。 */
const decreaseLabel = computed<string>(() => t("primitives.decrease").replace("{label}", props.label));
/** 增大按钮可访问名称。 */
const increaseLabel = computed<string>(() => t("primitives.increase").replace("{label}", props.label));

/** 根节点状态类。 */
const rootClasses = computed<Record<string, boolean>>(() => ({
  "al-stepper--disabled": props.disabled,
  "al-stepper--invalid": props.invalid,
  "al-stepper--modified": props.modified,
  [`al-stepper--source-${props.source}`]: props.modified,
}));

/** 输入框宽度：clamp(48px, 字符数 × 9px, 96px)。 */
const inputStyle = computed<CSSProperties>(() => {
  const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, draft.value.trim().length * CHAR_WIDTH));
  return { width: `${width}px` };
});

/** 输入框无障碍属性。 */
const inputAttrs = computed<Record<string, string | number>>(() => {
  const attrs: Record<string, string | number> = {
    "aria-label": inputLabel.value,
  };
  if (props.invalid) {
    attrs["aria-invalid"] = "true";
    if (props.errorId) {
      attrs["aria-describedby"] = props.errorId;
    }
  }
  return attrs;
});

watch(
  () => props.modelValue,
  (value) => {
    draft.value = formatText(value);
  },
  { immediate: true },
);

/**
 * 值变化时派发 update；可选是否同时提交。
 *
 * @param next 目标值
 * @param commit 是否立即派发 commit
 * @returns 是否发生变化
 */
function applyValue(next: number, commit: boolean): boolean {
  if (next === props.modelValue) {
    return false;
  }
  emit("update:modelValue", next);
  if (commit) {
    emit("commit");
  }
  return true;
}

/**
 * 该方向当前是否不可步进（禁用或已到边界）。
 *
 * @param direction 方向
 * @returns 是否被阻止
 */
function blocked(direction: 1 | -1): boolean {
  return props.disabled || (direction < 0 ? atMin.value : atMax.value);
}

/**
 * 步进一次。
 *
 * @param direction 方向：1 增大，-1 减小
 * @param commit 是否立即派发 commit
 * @returns 是否发生变化
 */
function stepBy(direction: 1 | -1, commit: boolean): boolean {
  if (blocked(direction)) {
    return false;
  }
  const next = quantize(props.modelValue + direction * stepSize.value);
  if (!applyValue(next, commit)) {
    return false;
  }
  draft.value = formatText(next);
  return true;
}

/** 停止按住计时。 */
function stopHold(): void {
  if (holdTimeout !== null) {
    clearTimeout(holdTimeout);
    holdTimeout = null;
  }
  if (holdInterval !== null) {
    clearInterval(holdInterval);
    holdInterval = null;
  }
}

/** 结束按压：连续步进后统一提交一次。 */
function endPress(): void {
  stopHold();
  if (pressDirty) {
    pressDirty = false;
    emit("commit");
  }
}

/**
 * 按钮按下：立即步进一次，400ms 后每 100ms 连续步进。
 *
 * @param direction 方向
 * @param event 指针事件
 */
function onButtonPointerDown(direction: 1 | -1, event: PointerEvent): void {
  if (blocked(direction) || event.button !== 0) {
    return;
  }
  if (focused.value) {
    commitDraft();
  }
  stopHold();
  pressDirty = stepBy(direction, false);
  holdTimeout = setTimeout(() => {
    holdTimeout = null;
    holdInterval = setInterval(() => {
      if (stepBy(direction, false)) {
        pressDirty = true;
      }
    }, HOLD_INTERVAL);
  }, HOLD_DELAY);
}

/**
 * 按钮点击：仅处理键盘 / 辅助技术触发（detail 为 0）的点击，指针点击已在按下时处理。
 *
 * @param direction 方向
 * @param event 鼠标事件
 */
function onButtonClick(direction: 1 | -1, event: MouseEvent): void {
  if (event.detail > 0 || blocked(direction)) {
    return;
  }
  stepBy(direction, true);
}

/**
 * 输入框键盘：ArrowUp/Down ±1 step、Shift+Arrow ±10 step、Enter 提交、Esc 取消。
 *
 * @param event 键盘事件
 */
function onInputKeyDown(event: KeyboardEvent): void {
  if (props.disabled) {
    return;
  }
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    event.preventDefault();
    const direction = event.key === "ArrowUp" ? 1 : -1;
    const base = parseDraft() ?? props.modelValue;
    const next = quantize(base + direction * stepSize.value * (event.shiftKey ? 10 : 1));
    if (applyValue(next, true)) {
      draft.value = formatText(next);
    }
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    commitDraft();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    draft.value = formatText(props.modelValue);
  }
}

/**
 * 解析草稿为数值。
 *
 * @returns 数值；空串或非数字时为 null
 */
function parseDraft(): number | null {
  const raw = draft.value.trim();
  if (raw === "") {
    return null;
  }
  const parsed = Number(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

/** 提交草稿：量化 + clamp；非法输入回退到当前值。 */
function commitDraft(): void {
  const parsed = parseDraft();
  if (parsed === null) {
    draft.value = formatText(props.modelValue);
    return;
  }
  const next = quantize(parsed);
  draft.value = formatText(next);
  applyValue(next, true);
}

/**
 * 同步输入框草稿。
 *
 * @param event 输入事件
 */
function onInput(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLInputElement) {
    draft.value = target.value;
  }
}

/** 输入框失焦：提交。 */
function onInputBlur(): void {
  focused.value = false;
  commitDraft();
}

onBeforeUnmount(() => {
  stopHold();
});
</script>

<template>
  <div class="al-stepper" :class="rootClasses">
    <button
      class="al-stepper__button al-stepper__button--decrease"
      type="button"
      :aria-label="decreaseLabel"
      :disabled="props.disabled || atMin"
      @pointerdown="onButtonPointerDown(-1, $event)"
      @pointerup="endPress"
      @pointerleave="endPress"
      @pointercancel="endPress"
      @blur="endPress"
      @click="onButtonClick(-1, $event)"
    >
      <Icon name="minus" :size="14" />
    </button>
    <input
      class="al-stepper__input"
      type="number"
      :value="draft"
      :min="props.min"
      :max="props.max"
      :step="stepSize"
      :size="Math.max(1, draft.trim().length)"
      :disabled="props.disabled"
      :style="inputStyle"
      v-bind="inputAttrs"
      @input="onInput"
      @keydown="onInputKeyDown"
      @focus="focused = true"
      @blur="onInputBlur"
    />
    <button
      class="al-stepper__button al-stepper__button--increase"
      type="button"
      :aria-label="increaseLabel"
      :disabled="props.disabled || atMax"
      @pointerdown="onButtonPointerDown(1, $event)"
      @pointerup="endPress"
      @pointerleave="endPress"
      @pointercancel="endPress"
      @blur="endPress"
      @click="onButtonClick(1, $event)"
    >
      <Icon name="plus" :size="14" />
    </button>
    <span class="al-stepper__unit">{{ props.unit }}</span>
  </div>
</template>
