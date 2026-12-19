<script setup lang="ts">
/**
 * 术语：带虚线下划线的按钮，点击 / Enter / Space 打开解释浮层，Esc 或点击外部关闭。
 *
 * 浮层宽 260px；位置取触发按钮的包围盒，取不到时退回视口左上角。
 */
import { computed, nextTick, onBeforeUnmount, ref, useId } from "vue";
import { t } from "../i18n/zh-CN";

/** 术语键。 */
export type GlossaryKey =
  | "lufs"
  | "truePeak"
  | "sibilance"
  | "noiseFloor"
  | "reverb"
  | "dynamics"
  | "eq"
  | "clipping"
  | "compression"
  | "stereoWidth";

/** 浮层宽度。 */
const POPOVER_WIDTH = 260;
/** 与按钮的间距。 */
const POPOVER_GAP = 6;
/** 视口左右留白。 */
const VIEWPORT_PADDING = 8;

const props = defineProps<{
  /** 术语。 */
  term: GlossaryKey;
}>();

const buttonRef = ref<HTMLButtonElement | null>(null);
const popoverRef = ref<HTMLElement | null>(null);
const open = ref<boolean>(false);
const popoverId = useId();
const coords = ref<{ left: number; top: number }>({ left: VIEWPORT_PADDING, top: VIEWPORT_PADDING });

const name = computed<string>(() => t(`glossary.name.${props.term}`));
const text = computed<string>(() => t(`glossary.${props.term}`));
const label = computed<string>(() => t("glossary.openLabel").replace("{term}", name.value));

const popoverStyle = computed<Record<string, string>>(() => ({
  left: `${coords.value.left}px`,
  top: `${coords.value.top}px`,
}));

/**
 * 计算浮层位置：按钮下方 6px、左对齐并夹在视口内；取不到布局时退回左上角。
 */
function place(): void {
  const rect = buttonRef.value?.getBoundingClientRect();
  const viewport = typeof window === "undefined" ? 0 : window.innerWidth;
  if (!rect || rect.width === 0 || viewport === 0) {
    coords.value = { left: VIEWPORT_PADDING, top: VIEWPORT_PADDING };
    return;
  }
  const maxLeft = Math.max(VIEWPORT_PADDING, viewport - POPOVER_WIDTH - VIEWPORT_PADDING);
  coords.value = {
    left: Math.min(Math.max(VIEWPORT_PADDING, rect.left), maxLeft),
    top: rect.bottom + POPOVER_GAP,
  };
}

/**
 * 打开浮层并注册外部关闭监听。
 */
function show(): void {
  if (open.value) {
    return;
  }
  open.value = true;
  document.addEventListener("keydown", onDocumentKeydown);
  document.addEventListener("click", onDocumentClick);
  void nextTick(place);
}

/**
 * 关闭浮层并移除监听。
 */
function hide(): void {
  if (!open.value) {
    return;
  }
  open.value = false;
  document.removeEventListener("keydown", onDocumentKeydown);
  document.removeEventListener("click", onDocumentClick);
}

/**
 * 切换浮层。
 */
function toggle(): void {
  if (open.value) {
    hide();
    return;
  }
  show();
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
 * 点击按钮与浮层之外时关闭。
 *
 * @param event 鼠标事件
 */
function onDocumentClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) {
    return;
  }
  if (buttonRef.value?.contains(target) === true || popoverRef.value?.contains(target) === true) {
    return;
  }
  hide();
}

/**
 * 按钮键盘：Enter / Space 切换，Esc 关闭。
 *
 * @param event 键盘事件
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    toggle();
    return;
  }
  if (event.key === "Escape") {
    hide();
  }
}

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onDocumentKeydown);
  document.removeEventListener("click", onDocumentClick);
});
</script>

<template>
  <button
    ref="buttonRef"
    type="button"
    class="guide-term"
    :aria-expanded="open ? 'true' : 'false'"
    :aria-label="label"
    v-bind="open ? { 'aria-describedby': popoverId } : {}"
    @click="toggle"
    @keydown="onKeydown"
  >
    <slot>{{ name }}</slot>
  </button>
  <div v-if="open" :id="popoverId" ref="popoverRef" class="guide-term__popover" role="tooltip" :style="popoverStyle">
    {{ text }}
  </div>
</template>
