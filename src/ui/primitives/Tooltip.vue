<script setup lang="ts">
/**
 * 提示气泡：悬停 200ms 后显示，键盘聚焦立即显示，指针移出 80ms 后关闭，Esc 关闭。
 *
 * 默认插槽必须是单个触发元素；组件克隆该元素并挂上 aria-describedby 与事件监听，
 * 克隆不可行（插槽为空或不是单个元素）时退化为 span.al-tooltip-anchor 包裹。
 */
import { cloneVNode, computed, h, nextTick, onBeforeUnmount, ref, useId } from "vue";
import type { VNode } from "vue";

const props = defineProps<{
  /** 提示文案。 */
  content: string;
}>();

const slots = defineSlots<{
  /** 触发元素：必须是单个元素。 */
  default?: () => VNode[];
}>();

/** 悬停多久后显示。 */
const SHOW_DELAY_MS = 200;
/** 指针移出多久后关闭。 */
const HIDE_DELAY_MS = 80;
/** 提示与触发元素之间的间距。 */
const GAP_PX = 6;

const tooltipId = useId();
const visible = ref(false);
const placement = ref<"above" | "below">("above");
const position = ref<{ left: number; top: number }>({ left: 0, top: 0 });
const tooltipRef = ref<HTMLElement | null>(null);
const triggerEl = ref<HTMLElement | null>(null);

let showTimer: number | null = null;
let hideTimer: number | null = null;
let pointerInside = false;
let focusInside = false;

const tooltipStyle = computed<Record<string, string>>(() => ({
  left: `${position.value.left}px`,
  top: `${position.value.top}px`,
}));

/**
 * 清除尚未触发的显示 / 隐藏定时器。
 */
function clearTimers(): void {
  if (showTimer !== null) {
    window.clearTimeout(showTimer);
    showTimer = null;
  }
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
}

/**
 * 显示提示并计算位置。
 */
function show(): void {
  clearTimers();
  if (visible.value) {
    return;
  }
  visible.value = true;
  document.addEventListener("keydown", onDocumentKeydown);
  void nextTick(updatePosition);
}

/**
 * 关闭提示。
 */
function hide(): void {
  clearTimers();
  if (!visible.value) {
    return;
  }
  visible.value = false;
  document.removeEventListener("keydown", onDocumentKeydown);
}

/**
 * Esc 关闭。
 *
 * @param event 键盘事件
 */
function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    hide();
  }
}

/**
 * 指针进入触发元素：延迟显示。
 */
function onPointerEnter(): void {
  pointerInside = true;
  clearTimers();
  if (!visible.value) {
    showTimer = window.setTimeout(show, SHOW_DELAY_MS);
  }
}

/**
 * 指针离开触发元素：延迟关闭；焦点仍在触发元素内时保持显示。
 */
function onPointerLeave(): void {
  pointerInside = false;
  clearTimers();
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    if (!pointerInside && !focusInside) {
      hide();
    }
  }, HIDE_DELAY_MS);
}

/**
 * 焦点进入触发元素：立即显示。
 */
function onFocusIn(): void {
  focusInside = true;
  show();
}

/**
 * 焦点离开触发元素：立即关闭；指针仍在触发元素上时保持显示。
 */
function onFocusOut(): void {
  focusInside = false;
  if (!pointerInside) {
    hide();
  }
}

/**
 * 计算提示位置：默认在触发元素上方 6px，上方空间不足时翻到下方；水平居中并夹在视口内。
 */
function updatePosition(): void {
  const trigger = triggerEl.value;
  const tip = tooltipRef.value;
  if (!trigger || !tip) {
    return;
  }
  const rect = trigger.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const fitsAbove = rect.top - GAP_PX - tipRect.height >= 0;
  const centered = rect.left + rect.width / 2 - tipRect.width / 2;
  const maxLeft = Math.max(0, window.innerWidth - tipRect.width);
  placement.value = fitsAbove ? "above" : "below";
  position.value = {
    left: Math.min(Math.max(0, centered), maxLeft),
    top: fitsAbove ? rect.top - GAP_PX - tipRect.height : rect.bottom + GAP_PX,
  };
}

/**
 * 记录触发元素（元素本身或组件根元素），供定位使用。
 *
 * @param value 模板引用
 */
function setTriggerRef(value: unknown): void {
  if (value instanceof HTMLElement) {
    triggerEl.value = value;
    return;
  }
  if (typeof value === "object" && value !== null && "$el" in value) {
    triggerEl.value = value.$el instanceof HTMLElement ? value.$el : null;
    return;
  }
  triggerEl.value = null;
}

/**
 * 生成触发节点：克隆插槽中的单个元素并挂上 aria-describedby 与事件监听；
 * 插槽不是单个元素时退化为 span.al-tooltip-anchor 包裹。
 *
 * @returns 触发节点
 */
function renderTrigger(): VNode {
  const nodes = slots.default?.() ?? [];
  const first = nodes[0];
  const listeners = {
    onMouseenter: onPointerEnter,
    onMouseleave: onPointerLeave,
    onFocusin: onFocusIn,
    onFocusout: onFocusOut,
  };
  const describedBy = visible.value ? tooltipId : "";
  if (first !== undefined && nodes.length === 1 && typeof first.type !== "symbol") {
    const existing = first.props?.["aria-describedby"];
    const merged = typeof existing === "string" && existing.length > 0 ? `${existing} ${describedBy}` : describedBy;
    const describedByAttr = merged.length > 0 ? { "aria-describedby": merged } : {};
    return cloneVNode(first, { ...listeners, ...describedByAttr, ref: setTriggerRef }, true);
  }
  const describedByAttr = describedBy.length > 0 ? { "aria-describedby": describedBy } : {};
  return h("span", { ...listeners, ...describedByAttr, ref: setTriggerRef, class: "al-tooltip-anchor" }, nodes);
}

onBeforeUnmount(() => {
  clearTimers();
  document.removeEventListener("keydown", onDocumentKeydown);
});
</script>

<template>
  <component :is="renderTrigger()" />
  <Teleport to="body">
    <div
      v-if="visible"
      :id="tooltipId"
      ref="tooltipRef"
      class="al-tooltip"
      :class="`al-tooltip--${placement}`"
      role="tooltip"
      :style="tooltipStyle"
    >
      {{ props.content }}
    </div>
  </Teleport>
</template>
