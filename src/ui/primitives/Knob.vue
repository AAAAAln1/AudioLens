<script setup lang="ts">
/**
 * 旋钮：270° 弧形值指示，支持指针拖拽、滚轮、键盘、数值编辑与双击复位。
 */
import { computed, nextTick, onBeforeUnmount, ref, useId } from "vue";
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
    /** 尺寸。 */
    size?: "sm" | "md" | "lg";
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
  { size: "md", disabled: false, invalid: false, modified: false, source: "default" },
);

const emit = defineEmits<{
  "update:modelValue": [value: number];
  commit: [];
  reset: [];
}>();

/** 圆心坐标（viewBox 48×48）。 */
const CENTER = 24;
/** 弧线半径与指针长度。 */
const ARC_RADIUS = 18;
const POINTER_RADIUS = 10;
/** 起点角度（左下）、顺时针扫描角度、正上方角度（双极性值弧起点）。 */
const START_ANGLE = 135;
const SWEEP_ANGLE = 270;

/** 滚轮提交防抖（毫秒）。 */
const WHEEL_COMMIT_DELAY = 100;

const dragging = ref(false);
const hovered = ref(false);
const focused = ref(false);
const editing = ref(false);
const dialRef = ref<HTMLElement | null>(null);
const editorRef = ref<HTMLInputElement | null>(null);
const tipId = useId();
let pointerId: number | null = null;
let lastPosition = 0;
let dragRatio = 0;
let dragDirty = false;
let wheelTimer: ReturnType<typeof setTimeout> | null = null;
let wheelDirty = false;

/** 步长：缺省取 (max - min) / 100。 */
const stepSize = computed<number>(() => {
  const step = props.step ?? (props.max - props.min) / 100;
  return step > 0 ? step : 1;
});
/** 是否对数映射：Hz 单位且跨度 ≥ 100 倍。 */
const logarithmic = computed<boolean>(() => props.unit === "Hz" && props.min > 0 && props.max / props.min >= 100);
/** 是否双极性：区间跨越 0。 */
const bipolar = computed<boolean>(() => props.min < 0 && props.max > 0);
/** 拖拽行程（像素）：lg 为 220，其余 160。 */
const dragRange = computed<number>(() => (props.size === "lg" ? 220 : 160));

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

/** 坐标取 3 位小数，避免路径字符串过长。 */
function round3(value: number): number {
  return Number(value.toFixed(3));
}

/** 极坐标 → 直角坐标（角度制，0° 指向右，顺时针为正）。 */
function polar(angle: number, radius: number): { x: number; y: number } {
  const radian = (angle * Math.PI) / 180;
  return { x: CENTER + radius * Math.cos(radian), y: CENTER + radius * Math.sin(radian) };
}

/**
 * 生成圆弧路径；顺时针 sweep-flag 为 1，跨 180° 时 large-arc-flag 为 1。
 *
 * @param from 起始角度（度）
 * @param to 结束角度（度）
 * @param radius 半径
 * @returns SVG 路径；角度差过小时为空串
 */
function arcPath(from: number, to: number, radius: number): string {
  const delta = to - from;
  if (Math.abs(delta) < 0.01) return "";
  const start = polar(from, radius);
  const end = polar(to, radius);
  const largeArc = Math.abs(delta) > 180 ? 1 : 0;
  const sweep = delta > 0 ? 1 : 0;
  return `M ${round3(start.x)} ${round3(start.y)} A ${radius} ${radius} 0 ${largeArc} ${sweep} ${round3(end.x)} ${round3(end.y)}`;
}

/** 当前值角度。 */
const angle = computed<number>(() => START_ANGLE + SWEEP_ANGLE * ratioOf(props.modelValue));
/** 轨道弧路径。 */
const trackPath = computed<string>(() => arcPath(START_ANGLE, START_ANGLE + SWEEP_ANGLE, ARC_RADIUS));
/** 值弧路径：双极性从正上方起画。 */
const valueArcPath = computed<string>(() =>
  arcPath(bipolar.value ? START_ANGLE + SWEEP_ANGLE * ratioOf(0) : START_ANGLE, angle.value, ARC_RADIUS),
);
/** 指针路径。 */
const pointerPath = computed<string>(() => {
  const tip = polar(angle.value, POINTER_RADIUS);
  return `M ${CENTER} ${CENTER} L ${round3(tip.x)} ${round3(tip.y)}`;
});
/** 读数文本：去浮点噪声。 */
const valueText = computed<string>(() => String(Number(props.modelValue.toFixed(6))));
/** 读数 + 单位。 */
const valueWithUnit = computed<string>(() => (props.unit ? `${valueText.value} ${props.unit}` : valueText.value));
/** 范围文案。 */
const rangeText = computed<string>(() =>
  t("primitives.range")
    .replace("{min}", String(props.min))
    .replace("{max}", String(props.max))
    .replace("{unit}", props.unit),
);

/** 根节点状态类。 */
const rootClasses = computed<Record<string, boolean>>(() => ({
  [`al-knob--${props.size}`]: true,
  "al-knob--disabled": props.disabled,
  "al-knob--invalid": props.invalid,
  "al-knob--modified": props.modified,
  "al-knob--dragging": dragging.value,
}));

/** slider 无障碍属性。 */
const dialAttrs = computed<Record<string, string | number>>(() => {
  const attrs: Record<string, string | number> = {
    role: "slider",
    tabindex: props.disabled ? -1 : 0,
    "aria-label": props.label,
    "aria-valuemin": props.min,
    "aria-valuemax": props.max,
    "aria-valuenow": props.modelValue,
    "aria-valuetext": valueWithUnit.value,
  };
  if (props.disabled) attrs["aria-disabled"] = "true";
  if (props.invalid) attrs["aria-invalid"] = "true";
  if (props.invalid && props.errorId) attrs["aria-describedby"] = props.errorId;
  return attrs;
});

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
  lastPosition = event.clientY;
  dragRatio = ratioOf(props.modelValue);
  dragDirty = false;
  dragging.value = true;
  if (typeof target.setPointerCapture === "function") target.setPointerCapture(event.pointerId);
}

/**
 * 指针移动：按位移增量换算比例并实时派发 update。
 *
 * @param event 指针事件
 */
function onPointerMove(event: PointerEvent): void {
  if (!dragging.value || pointerId !== event.pointerId) return;
  const delta = ((lastPosition - event.clientY) / dragRange.value) * (event.shiftKey ? 0.2 : 1);
  lastPosition = event.clientY;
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
 * 滚轮：1 格 = 1 step，Ctrl/Cmd + 滚轮 = 10 step，防抖后提交。
 *
 * @param event 滚轮事件
 */
function onWheel(event: WheelEvent): void {
  if (props.disabled || editing.value || event.deltaY === 0 || !focused.value) return;
  event.preventDefault();
  const steps = (event.deltaY < 0 ? 1 : -1) * (event.ctrlKey || event.metaKey ? 10 : 1);
  if (applyValue(quantize(props.modelValue + steps * stepSize.value))) wheelDirty = true;
  if (wheelTimer !== null) clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => {
    wheelTimer = null;
    if (wheelDirty) {
      wheelDirty = false;
      emit("commit");
    }
  }, WHEEL_COMMIT_DELAY);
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
 * 输入框键盘：Enter 提交、Esc 取消，焦点回到旋钮。
 *
 * @param event 键盘事件
 */
function onEditorKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Enter" && event.key !== "Escape") return;
  event.preventDefault();
  if (event.key === "Enter") commitEditing();
  else editing.value = false;
  dialRef.value?.focus();
}

/** 双击复位。 */
function onDoubleClick(): void {
  if (!props.disabled) emit("reset");
}

onBeforeUnmount(() => {
  if (wheelTimer !== null) clearTimeout(wheelTimer);
});
</script>

<template>
  <div class="al-knob" :class="rootClasses" @pointerenter="hovered = true" @pointerleave="hovered = false">
    <div v-if="hovered || focused || dragging" :id="tipId" class="al-knob__tip" role="tooltip">
      <span class="al-knob__tip-label">{{ props.label }}</span>
      <span class="al-knob__tip-value">{{ valueWithUnit }}</span>
      <span class="al-knob__tip-range">{{ rangeText }}</span>
    </div>
    <div
      ref="dialRef"
      class="al-knob__dial"
      v-bind="dialAttrs"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerEnd"
      @pointercancel="onPointerEnd"
      @wheel="onWheel"
      @keydown="onKeyDown"
      @dblclick="onDoubleClick"
      @focus="focused = true"
      @blur="focused = false"
    >
      <svg class="al-knob__svg" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <path class="al-knob__arc al-knob__arc--track" :d="trackPath" />
        <path class="al-knob__arc al-knob__arc--value" :d="valueArcPath" />
        <circle class="al-knob__cap" cx="24" cy="24" r="12.5" />
        <path class="al-knob__pointer" :d="pointerPath" />
      </svg>
    </div>
    <div class="al-knob__value" @click="startEditing">
      <input
        v-if="editing"
        ref="editorRef"
        class="al-knob__input"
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
        <span class="al-knob__readout">{{ valueText }}</span>
        <span v-if="props.unit" class="al-knob__unit">{{ props.unit }}</span>
        <span
          v-if="props.modified"
          class="al-knob__dot"
          :class="`al-knob__dot--${props.source}`"
          :title="t(`source.${props.source}`)"
        />
      </template>
    </div>
    <div class="al-knob__label">{{ props.label }}</div>
  </div>
</template>
