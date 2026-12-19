<script setup lang="ts">
import type { Ref } from "vue";
import type { AppView } from "../types";
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { isDemoFile } from "../../app/sample-loader";
import { videoKey } from "../../app/video-session";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import { GUIDE_TOUR_STEPS } from "./useGuideTour";

/** 气泡与目标的间距。 */
const GAP_PX = 8;
/** 视口留白。 */
const VIEWPORT_PADDING = 8;
/** 兜底气泡尺寸（取不到布局时使用）。 */
const FALLBACK_WIDTH = 320;
const FALLBACK_HEIGHT = 180;
/** 兜底位置：视口右下。 */
const FALLBACK_STYLE: Readonly<Record<string, string>> = { right: "16px", bottom: "16px" };

const props = defineProps<{
  /** 是否打开。 */
  open: boolean;
}>();

const emit = defineEmits<{
  finish: [];
  skip: [];
}>();

const bubbleRef = ref<HTMLElement | null>(null);
const titleId = useId();
const stepIndex = ref<number>(0);
const bubbleStyle = ref<Record<string, string>>({ ...FALLBACK_STYLE });

let highlighted: HTMLElement | null = null;
let previousFocus: HTMLElement | null = null;

const total = GUIDE_TOUR_STEPS.length;

const title = computed<string>(() => {
  const step = GUIDE_TOUR_STEPS[stepIndex.value];
  return step === undefined ? "" : t(step.titleKey);
});

const body = computed<string>(() => {
  const step = GUIDE_TOUR_STEPS[stepIndex.value];
  return step === undefined ? "" : t(step.bodyKey);
});

const counter = computed<string>(() =>
  t("guide.tour.counter")
    .replace("{current}", String(stepIndex.value + 1))
    .replace("{total}", String(total)),
);

/** 是否第一步：没有更早的可用步骤。 */
const context = inject<{
  view: Ref<AppView>;
  ready: Ref<boolean>;
  result: Ref<boolean>;
  expandAgent(): void;
} | null>("guideContext", null);
const dock = shallowRef<HTMLElement | null>(null);
const video = inject(videoKey, null);
const demo = computed(() => dock.value && video?.source.value && isDemoFile(video.source.value.file));
const isFirst = computed(() => stepIndex.value === 0);
const waiting = ref(false);
const tip = computed(() =>
  t(stepIndex.value === 5 ? "ink.guideApply" : stepIndex.value === 1 ? "ink.guideImport" : "ink.wait"),
);

/** 是否最后一步：没有更晚的可用步骤。 */
const isLast = computed(() => stepIndex.value === total - 1);

/**
 * 查询锚点元素。
 *
 * @param anchor 选择器
 * @returns 元素或 null
 */
function queryAnchor(anchor: string): HTMLElement | null {
  if (typeof document === "undefined") {
    return null;
  }
  const element = document.querySelector(anchor);
  if (context && element) {
    if (stepIndex.value === 6) return document.querySelector<HTMLElement>(".agent-zone__controls");
    if (stepIndex.value === 4) return element.querySelector<HTMLElement>(".al-unit__head");
    if (stepIndex.value === 3 && innerWidth < 900) return element.querySelector<HTMLElement>(".al-knob");
    if (stepIndex.value === 0) return element.querySelector<HTMLElement>(".drop-zone__choose");
  }
  return element instanceof HTMLElement ? element : null;
}

function highlight(element: HTMLElement | null): void {
  highlighted?.classList.remove("guide-target");
  highlighted = element;
  highlighted?.classList.add("guide-target");
}

/**
 * 计算气泡位置：目标下方 8px，空间不足时上方，水平夹在视口内；取不到布局时退回右下角。
 */
function updatePosition(): void {
  if (dock.value) return;
  const step = GUIDE_TOUR_STEPS[stepIndex.value];
  const anchor = step === undefined ? null : queryAnchor(step.anchor);
  const bubble = bubbleRef.value;
  const rect = anchor?.getBoundingClientRect();
  const viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth;
  const viewportHeight = typeof window === "undefined" ? 0 : window.innerHeight;
  const hasLayout = rect !== undefined && (rect.width > 0 || rect.height > 0);
  if (!anchor || !bubble || !hasLayout || rect === undefined || viewportWidth === 0 || viewportHeight === 0) {
    bubbleStyle.value = waiting.value ? { top: "56px", left: "12px" } : { ...FALLBACK_STYLE };
    return;
  }
  const bubbleRect = bubble.getBoundingClientRect();
  const width = bubbleRect.width > 0 ? bubbleRect.width : FALLBACK_WIDTH;
  const height = bubbleRect.height > 0 ? bubbleRect.height : FALLBACK_HEIGHT;
  const below = rect.bottom + GAP_PX;
  const trigger =
    stepIndex.value === 1 ? document.querySelector(".view--diagnosis .view__actions")?.getBoundingClientRect() : null;
  const above = Math.min(rect.top, trigger?.top ?? Infinity) - GAP_PX - height;
  const rawTop = above >= 8 ? above : below;
  // 两种方向都放不下时（高目标 / 小视口）夹到视口内，避免按钮点不到。
  const top = Math.min(
    Math.max(VIEWPORT_PADDING, rawTop),
    Math.max(VIEWPORT_PADDING, viewportHeight - height - VIEWPORT_PADDING),
  );
  const left = Math.min(
    Math.max(VIEWPORT_PADDING, rect.left),
    Math.max(VIEWPORT_PADDING, viewportWidth - width - VIEWPORT_PADDING),
  );
  bubbleStyle.value = { left: `${left}px`, top: `${Math.max(VIEWPORT_PADDING, top)}px` };
}

/**
 * 聚焦气泡主按钮。
 */
function focusPrimary(): void {
  bubbleRef.value
    ?.querySelector<HTMLButtonElement>('[data-testid="guide-tour-next"]')
    ?.focus({ preventScroll: !!dock.value });
}

let observer: MutationObserver | null = null;
function locate() {
  const anchor = queryAnchor(GUIDE_TOUR_STEPS[stepIndex.value]?.anchor ?? ".drop-zone");
  // 诊断引导与增强键共用容器，随摘要一起在桌面和手机之间移动。
  dock.value =
    stepIndex.value === 1 && anchor && context
      ? (anchor.parentElement?.querySelector<HTMLElement>(".diagnosis-view__controls") ?? null)
      : null;
  waiting.value = !anchor;
  highlight(anchor);
  const host = anchor?.closest(".console__view");
  if (anchor && host) {
    const r = anchor.getBoundingClientRect(),
      b = host.getBoundingClientRect();
    if (r.top < b.top + 8 || r.bottom > b.bottom - 52) host.scrollTop += r.top - b.top - 12;
  }
  if (!anchor && typeof MutationObserver !== "undefined") {
    observer?.disconnect();
    observer = new MutationObserver(() => {
      if (queryAnchor(GUIDE_TOUR_STEPS[stepIndex.value]?.anchor ?? ".drop-zone")) {
        observer?.disconnect();
        locate();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  void nextTick(() => {
    updatePosition();
    focusPrimary();
  });
}
function goTo(from: number) {
  if (from < 0 || from >= total) return;
  stepIndex.value = from;
  observer?.disconnect();
  if (context) {
    if (from === 0) context.view.value = "import";
    else if (from === 1 && context.ready.value) context.view.value = "diagnosis";
    else if (from >= 2 && from <= 4 && context.ready.value) context.view.value = "parameter";
    else if (from === 5 && context.result.value) context.view.value = "verify";
    else if (from === 6) context.expandAgent();
    void nextTick(() => {
      if (props.open) locate();
    });
    return;
  }
  locate();
}

/**
 * 清除高亮并把焦点还给打开前的元素。
 */
function cleanup(): void {
  observer?.disconnect();
  dock.value = null;
  window.removeEventListener("resize", updatePosition);
  window.removeEventListener("scroll", updatePosition, true);
  highlight(null);
  const target = previousFocus;
  previousFocus = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
  else if (target)
    document
      .querySelector<HTMLElement>(".console__context-title, #diagnosis-summary-title")
      ?.focus({ preventScroll: true });
}

/**
 * 取消高亮与监听（卸载时兜底）。
 */
function dispose(): void {
  cleanup();
}

/**
 * 下一步：已是最后一步则完成。
 */
function next(): void {
  if (waiting.value) {
    locate();
    return;
  }
  if (isLast.value) {
    finish();
    return;
  }
  goTo(stepIndex.value + 1);
}

/**
 * 上一步。
 */
function prev(): void {
  goTo(stepIndex.value - 1);
}

/**
 * 完成：派发 finish 并清除高亮。
 */
function finish(): void {
  cleanup();
  emit("finish");
}

/**
 * 跳过：派发 skip 并清除高亮。
 */
function skip(): void {
  cleanup();
  emit("skip");
}

function openDemo(): void {
  skip();
  context?.expandAgent();
}

/**
 * 气泡键盘：Esc 跳过、← 上一步、→ / Enter 下一步（按钮上的 Enter 交给原生点击）。
 *
 * @param event 键盘事件
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    skip();
    return;
  }
  if (event.key === "ArrowLeft") {
    event.preventDefault();
    prev();
    return;
  }
  const onButton = event.target instanceof HTMLElement && event.target.tagName === "BUTTON";
  if (event.key === "ArrowRight" || (event.key === "Enter" && !onButton)) {
    event.preventDefault();
    next();
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      stepIndex.value = 0;
      window.addEventListener("resize", updatePosition);
      window.addEventListener("scroll", updatePosition, true);
      const page = context?.view.value;
      goTo(page === "diagnosis" ? 1 : page === "parameter" ? 2 : page === "verify" ? 5 : 0);
      return;
    }
    cleanup();
  },
  { immediate: true },
);

if (context) {
  // 用户直接开始增强或手调时，旧步骤不跟到下一屏。
  watch(context.view, (view) => {
    if (props.open && stepIndex.value === 1 && view !== "diagnosis" && !waiting.value) skip();
  });
}

onBeforeUnmount(dispose);
</script>

<template>
  <Teleport :to="dock ?? 'body'" :disabled="!dock">
    <div
      v-if="props.open"
      ref="bubbleRef"
      class="guide-tour"
      :class="{ 'guide-tour--docked': dock }"
      :style="dock ? {} : bubbleStyle"
      :role="dock ? 'region' : 'dialog'"
      :aria-labelledby="titleId"
      data-testid="guide-tour"
      @keydown="onKeydown"
    >
      <p class="guide-tour__counter">{{ counter }}</p>
      <h2 :id="titleId" class="guide-tour__title" :class="{ 'visually-hidden': dock }">{{ title }}</h2>
      <button v-if="demo" type="button" class="guide-tour__body guide-tour__demo" @click="openDemo">
        {{ t("video.demoShortcut") }}
      </button>
      <p v-else class="guide-tour__body">{{ waiting ? tip : body }}</p>
      <div class="guide-tour__actions">
        <AppButton
          variant="ghost"
          data-testid="guide-tour-skip"
          :aria-label="t('guide.tour.skip')"
          :title="t('guide.tour.skip')"
          @click="skip"
        >
          {{ dock ? "×" : t("guide.tour.skip") }}
        </AppButton>
        <span class="guide-tour__spacer"></span>
        <AppButton
          variant="secondary"
          :disabled="isFirst"
          :aria-label="t('guide.tour.prev')"
          :title="t('guide.tour.prev')"
          data-testid="guide-tour-prev"
          @click="prev"
        >
          {{ dock ? "‹" : t("guide.tour.prev") }}
        </AppButton>
        <AppButton :variant="dock ? 'secondary' : 'primary'" data-testid="guide-tour-next" @click="next">
          {{
            dock
              ? t("guide.tour.resume")
              : waiting
                ? t("ink.continue")
                : isLast
                  ? t("guide.tour.done")
                  : t("guide.tour.next")
          }}
        </AppButton>
      </div>
    </div>
  </Teleport>
</template>
