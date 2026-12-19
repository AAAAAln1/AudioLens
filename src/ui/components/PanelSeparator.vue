<script setup lang="ts">
/**
 * 可调整面板分隔条：Pointer Events 拖动、键盘调整、双击恢复默认。
 *
 * 分隔条只派发布局变更，不触碰音频、处理或 Agent 状态。
 */
import { computed, onBeforeUnmount, ref } from "vue";

const props = defineProps<{
  /** 方向：vertical 用于左右分栏，horizontal 用于上下分区。 */
  orientation: "vertical" | "horizontal";
  /** 当前值（px）。 */
  value: number;
  reverse?: boolean;
  /** 最小值。 */
  min: number;
  /** 最大值。 */
  max: number;
  /** 可访问名称。 */
  label: string;
  /** 双击恢复值。 */
  defaultValue: number;
}>();

const emit = defineEmits<{
  "update:value": [value: number];
  commit: [value: number];
  reset: [];
}>();

const dragging = ref(false);
let pointerId: number | null = null;
let startPosition = 0;
let startValue = 0;
let lastValue = 0;
let previousUserSelect = "";
let previousCursor = "";

const ariaOrientation = computed<"vertical" | "horizontal">(() =>
  props.orientation === "vertical" ? "vertical" : "horizontal",
);

/**
 * 限制到区间。
 *
 * @param value 数值
 * @returns 限制值
 */
function clampValue(value: number): number {
  return Math.min(props.max, Math.max(props.min, Math.round(value)));
}

/**
 * 开始拖动。
 *
 * @param event 指针事件
 */
function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) {
    return;
  }
  const target = event.currentTarget as HTMLElement | null;
  if (!target) {
    return;
  }
  event.preventDefault();
  pointerId = event.pointerId;
  dragging.value = true;
  startPosition = props.orientation === "vertical" ? event.clientX : event.clientY;
  startValue = props.value;
  lastValue = props.value;
  if (typeof target.setPointerCapture === "function") {
    target.setPointerCapture(event.pointerId);
  }
  if (typeof document !== "undefined") {
    previousUserSelect = document.body.style.userSelect;
    previousCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = props.orientation === "vertical" ? "col-resize" : "row-resize";
  }
}

/**
 * 拖动中。
 *
 * @param event 指针事件
 */
function onPointerMove(event: PointerEvent): void {
  if (!dragging.value || pointerId !== event.pointerId) {
    return;
  }
  const current = props.orientation === "vertical" ? event.clientX : event.clientY;
  const delta = current - startPosition;
  lastValue = clampValue(startValue + (props.reverse ? -delta : delta));
  emit("update:value", lastValue);
}

/**
 * 结束拖动并释放指针捕获。
 *
 * @param event 指针事件
 */
function onPointerUp(event: PointerEvent): void {
  if (pointerId !== event.pointerId) {
    return;
  }
  const target = event.currentTarget as HTMLElement | null;
  if (target && typeof target.hasPointerCapture === "function" && target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId);
  }
  finishDrag();
}

/**
 * 取消拖动。
 *
 * @param event 指针事件
 */
function onPointerCancel(event: PointerEvent): void {
  if (pointerId !== event.pointerId) {
    return;
  }
  finishDrag();
}

/**
 * 结束拖动状态并提交。
 */
function finishDrag(): void {
  if (!dragging.value) {
    return;
  }
  dragging.value = false;
  pointerId = null;
  if (typeof document !== "undefined") {
    document.body.style.userSelect = previousUserSelect;
    document.body.style.cursor = previousCursor;
  }
  emit("commit", clampValue(lastValue));
}

/**
 * 键盘调整：方向键 ±8，Shift ±24，Home/End 到边界。
 *
 * @param event 键盘事件
 */
function onKeyDown(event: KeyboardEvent): void {
  const decreaseKey = props.orientation === "vertical" ? "ArrowLeft" : "ArrowUp";
  const increaseKey = props.orientation === "vertical" ? "ArrowRight" : "ArrowDown";
  const step = event.shiftKey ? 24 : 8;
  let next: number | null = null;
  if (event.key === decreaseKey) {
    next = props.value - step;
  } else if (event.key === increaseKey) {
    next = props.value + step;
  } else if (event.key === "Home") {
    next = props.min;
  } else if (event.key === "End") {
    next = props.max;
  }
  if (next === null) {
    return;
  }
  event.preventDefault();
  const value = clampValue(next);
  emit("update:value", value);
  emit("commit", value);
}

/**
 * 双击恢复默认值。
 */
function onDoubleClick(): void {
  emit("reset");
}

onBeforeUnmount(() => {
  if (typeof document !== "undefined") {
    document.body.style.userSelect = previousUserSelect;
    document.body.style.cursor = previousCursor;
  }
});
</script>

<template>
  <div
    class="panel-separator"
    :class="[`panel-separator--${props.orientation}`, { 'panel-separator--active': dragging }]"
    role="separator"
    tabindex="0"
    :aria-orientation="ariaOrientation"
    :aria-label="props.label"
    :aria-valuemin="props.min"
    :aria-valuemax="props.max"
    :aria-valuenow="Math.round(props.value)"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @keydown="onKeyDown"
    @dblclick="onDoubleClick"
  >
    <span class="panel-separator__grip" aria-hidden="true" />
  </div>
</template>
