<script setup lang="ts">
/**
 * 快捷键帮助弹层。
 *
 * 打开时把焦点移入对话框并限制 Tab 循环，关闭后归还焦点；结构与层级与 Dialog 原语一致。
 */
import { nextTick, ref, watch } from "vue";
import type { ShortcutRow } from "../../app/useAppShortcuts";
import { t } from "../i18n/zh-CN";
import Icon from "../primitives/Icon.vue";
import ShortcutHint from "../primitives/ShortcutHint.vue";

const props = defineProps<{
  open: boolean;
  rows: readonly ShortcutRow[];
}>();

const emit = defineEmits<{
  close: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const closeRef = ref<HTMLButtonElement | null>(null);
let previousFocus: HTMLElement | null = null;

/**
 * 关闭弹层。
 */
function close(): void {
  emit("close");
}

/**
 * Tab 焦点循环与 Esc 关闭。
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
  }
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      await nextTick();
      closeRef.value?.focus();
      return;
    }
    previousFocus?.focus();
    previousFocus = null;
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="open" class="al-dialog-backdrop" @click.self="close">
    <section
      ref="dialogRef"
      class="al-dialog al-dialog--md shortcuts-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcuts-title"
      data-testid="shortcuts-dialog"
      @keydown="onKeydown"
    >
      <header class="al-dialog__header">
        <h2 id="shortcuts-title" class="al-dialog__title">{{ t("app.shortcuts") }}</h2>
        <button ref="closeRef" type="button" class="al-dialog__close" :aria-label="t('settings.close')" @click="close">
          <Icon name="close" :size="16" />
        </button>
      </header>
      <div class="al-dialog__body">
        <dl class="shortcuts-dialog__list">
          <template v-for="row in rows" :key="row.keys">
            <dt>
              <ShortcutHint>{{ row.keys }}</ShortcutHint>
            </dt>
            <dd>{{ row.action }}</dd>
          </template>
        </dl>
      </div>
    </section>
  </div>
</template>
