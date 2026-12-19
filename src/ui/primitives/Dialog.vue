<script setup lang="ts">
/**
 * 模态对话框：Teleport 到 body，打开时聚焦关闭按钮、Tab 在对话框内循环、关闭后归还焦点。
 *
 * 焦点陷阱沿用 ShortcutsDialog.vue 的实现（同一选择器与同一首尾循环逻辑）。
 */
import { computed, nextTick, ref, useId, useSlots, watch } from "vue";
import Icon from "./Icon.vue";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    /** 是否打开；false 时不渲染任何 DOM。 */
    open: boolean;
    /** 标题。 */
    title: string;
    /** 宽度档位。 */
    size?: "sm" | "md" | "lg";
    /** 点击遮罩是否关闭。 */
    closeOnBackdrop?: boolean;
    panelClass?: string;
  }>(),
  { size: "md", closeOnBackdrop: true },
);

const emit = defineEmits<{
  close: [];
}>();

const slots = useSlots();
const titleId = useId();
const dialogRef = ref<HTMLElement | null>(null);
const closeRef = ref<HTMLButtonElement | null>(null);
const hasFooter = computed<boolean>(() => slots.footer !== undefined);
let previousFocus: HTMLElement | null = null;

/**
 * 关闭对话框。
 */
function close(): void {
  emit("close");
}

/**
 * 点击遮罩关闭（closeOnBackdrop 为 false 时不关闭）。
 */
function onBackdropClick(): void {
  if (props.closeOnBackdrop) {
    close();
  }
}

/**
 * Esc 关闭并阻止冒泡；Tab / Shift+Tab 在对话框内循环，焦点落到对话框外时拉回。
 *
 * @param event 键盘事件
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== "Tab" || !dialogRef.value) {
    return;
  }
  const focusable = Array.from(
    dialogRef.value.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => !element.hasAttribute("disabled"));
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    return;
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
    return;
  }
  if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
    return;
  }
  if (!dialogRef.value.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
  }
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      await nextTick();
      const initial = dialogRef.value?.querySelector<HTMLElement>("[data-initial-focus]");
      (initial ?? closeRef.value)?.focus();
      return;
    }
    previousFocus?.focus();
    previousFocus = null;
  },
  { immediate: true },
);
</script>

<template>
  <Teleport v-if="props.open" to="body">
    <div class="al-dialog-backdrop" @click.self="onBackdropClick">
      <section
        ref="dialogRef"
        class="al-dialog"
        :class="[`al-dialog--${props.size}`, props.panelClass]"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        @keydown.stop="onKeydown"
      >
        <header class="al-dialog__header">
          <h2 :id="titleId" class="al-dialog__title">{{ props.title }}</h2>
          <button
            ref="closeRef"
            type="button"
            class="al-dialog__close"
            :aria-label="t('primitives.close')"
            @click="close"
          >
            <Icon name="close" :size="16" />
          </button>
        </header>
        <div class="al-dialog__body">
          <slot />
        </div>
        <footer v-if="hasFooter" class="al-dialog__footer">
          <slot name="footer" />
        </footer>
      </section>
    </div>
  </Teleport>
</template>
