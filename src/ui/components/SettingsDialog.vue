<script setup lang="ts">
/**
 * 设置对话框：模型管理、运行参数与主题。
 * 结构、层级与焦点行为与 Dialog 原语一致（原语使用 Teleport，宿主测试按子树查找，故就地渲染）。
 */
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import AgentSettings from "./agent/AgentSettings.vue";
import { localAgent } from "../../app/agent-config";
import { catalog, refreshModels } from "../../app/agent-models";
import { isCustomModel } from "../../core/llm/models";
import ModelList from "./agent/ModelList.vue";
import ModelEditor from "./agent/ModelEditor.vue";
import StudioCat from "./StudioCat.vue";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import Icon from "../primitives/Icon.vue";

const props = defineProps<{
  open: boolean;
  theme: "light" | "dark";
  start?: string;
}>();

const emit = defineEmits<{
  close: [];
  "toggle-theme": [];
}>();

const live = inject("liveAssistant", false);
const dialogRef = ref<HTMLElement | null>(null);
const closeButton = ref<HTMLButtonElement | null>(null);
let previousFocus: HTMLElement | null = null;
onBeforeUnmount(() => previousFocus?.focus());
const view = ref("");
const signal = ref("idle");
const editing = computed(() => view.value === "add" || isCustomModel(view.value));
const profile = computed(() => catalog.models.find(({ id }) => id === view.value));
const pageTitle = computed(() =>
  editing.value ? (profile.value ? "models.editTitle" : "models.new") : "settings.title",
);
function show(id = "") {
  signal.value = "idle";
  view.value = id;
  void nextTick(() => {
    const body = dialogRef.value?.querySelector<HTMLElement>(".al-dialog__body");
    if (body) body.scrollTop = 0;
    const target = editing.value ? "#model-url" : '.model-tabs button[aria-pressed="true"]';
    dialogRef.value?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  });
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const start = props.start ?? "";
      view.value = start === "params" || (localAgent && (start === "add" || isCustomModel(start))) ? start : "";
      if (view.value !== "params") void refreshModels();
      await nextTick();
      if (view.value) show(view.value);
      else closeButton.value?.focus();
      return;
    }
    previousFocus?.focus();
    previousFocus = null;
  },
  { immediate: true },
);

/**
 * 关闭。
 */
function close(): void {
  emit("close");
}

/**
 * Esc 关闭并阻止冒泡；Tab / Shift+Tab 在对话框内循环。
 *
 * @param event 键盘事件
 */
function onKeyDown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.stopPropagation();
    if (editing.value) show();
    else close();
    return;
  }
  if (event.key !== "Tab" || !dialogRef.value) {
    return;
  }
  const focusable = Array.from(
    dialogRef.value.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => !element.matches(":disabled") && element.getClientRects().length);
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
</script>

<template>
  <div v-if="props.open" class="al-dialog-backdrop settings-backdrop" :class="{ 'dawn-theme': live }" @click.self="close">
    <section
      ref="dialogRef"
      class="al-dialog al-dialog--md settings-dialog"
      :class="{ 'settings-dialog--editor': editing }"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      @keydown="onKeyDown"
    >
      <header class="al-dialog__header" :class="{ 'model-header': editing }">
        <button v-if="editing" type="button" class="al-dialog__close" :aria-label="t('models.return')" @click="show()">
          <Icon name="chevron-left" />
        </button>
        <StudioCat v-if="!editing" pose="listen" />
        <div class="settings-dialog__heading">
          <h2 id="settings-title" class="al-dialog__title">{{ t(pageTitle) }}</h2>
          <small v-if="editing">{{ t("models.protocol") }}</small>
        </div>
        <div v-if="editing" class="model-header__scene" :data-state="signal" aria-hidden="true">
          <svg viewBox="0 0 164 42" shape-rendering="crispEdges">
            <path
              fill="#8876ff"
              opacity=".22"
              d="M0 42v-2h8v-5h9v-3h9v-6h5v-4h6v5h4v-7h5v-6h1v6h6v12h4v-9h7v5h7v-3h9v-9h19v15h7v-5h9v-9h8v7h6v-3h7v8h4v4h9v3h6v4h9v2z"
            />
            <path
              fill="#9c91ff"
              opacity=".55"
              d="M11 33h4v1h-4zM24 29h1v1h-1zM33 24h2v1h-2zM43 22h2v1h-2zM48 24h3v1h-3zM60 25h2v1h-2zM120 19h1v2h-1zM131 24h2v1h-2zM131 26h2v1h-2zM140 31h4v1h-4z"
            />
            <path v-if="live" fill="#ffbd76" d="M32 7h8v2h3v3h2v5H27v-5h2V9h3zm-5 12h18v2H27zm4 4h10v1H31z" />
            <path
              v-else
              fill="#c8c0ff"
              d="M36 5h4v1h-2v2h-1v4h1v2h2v1h4v-1h2v-2h1v3h-2v2h-2v1h-7v-1h-2v-2h-1v-2h-1v-3h1V8h1V6h2z"
            />
            <path
              fill="#9583ff"
              d="M17 17h1v3h-1zM16 18h3v1h-3zM56 6h1v1h-1zM69 2h1v1h-1zM119 9h1v1h-1zM148 15h1v1h-1z"
            />
            <path fill="#75e9ff" d="M66 12h1v5h-1zM64 14h5v1h-5zM131 10h1v3h-1zM130 11h3v1h-3z" />
            <path fill="#f899de" d="M46 13h1v1h-1zM79 8h1v1h-1zM112 7h1v2h-1zM139 18h1v1h-1z" />
            <g
              v-for="(height, i) in [
                1, 2, 1, 3, 4, 2, 3, 5, 3, 4, 7, 9, 5, 6, 4, 7, 5, 3, 4, 1, 2, 1, 2, 1, 3, 4, 1, 5, 3, 6, 8, 5, 4, 7, 5,
                3, 1, 3, 2, 1,
              ]"
              :key="i"
            >
              <path
                class="model-header__peak"
                :d="`M${4 * i + 3} 41v-${2 * height}`"
                :stroke="i % 4 === 0 ? '#67e5ff' : '#9687ff'"
                :style="{ animationDelay: `${-i * 137}ms` }"
                stroke-dasharray="1 1"
                stroke-width="2"
              />
            </g>
          </svg>
          <StudioCat :pose="signal === 'error' ? 'reset' : 'listen'" />
        </div>
        <button
          ref="closeButton"
          type="button"
          class="al-dialog__close"
          :aria-label="t('settings.close')"
          @click="close"
        >
          <Icon name="close" :size="16" />
        </button>
      </header>
      <div v-if="!editing" class="model-tabs">
        <button
          type="button"
          :aria-pressed="!view"
          @click="
            show();
            refreshModels();
          "
        >
          {{ t("models.title") }}
        </button>
        <button type="button" :aria-pressed="!!view" @click="show('params')">{{ t("models.params") }}</button>
      </div>
      <div class="al-dialog__body" :class="{ 'model-body': editing }">
        <ModelEditor v-if="editing" :profile="profile" @status="signal = $event" @saved="$event ? close() : show()" />
        <AgentSettings v-else-if="view === 'params'" />
        <ModelList v-else @open="show" />
      </div>
      <footer v-if="!editing" class="al-dialog__footer">
        <AppButton
          v-if="!live"
          variant="secondary"
          size="sm"
          :icon="props.theme === 'dark' ? 'sun' : 'moon'"
          @click="emit('toggle-theme')"
        >
          {{ props.theme === "light" ? t("settings.themeDark") : t("settings.themeLight") }}
        </AppButton>
        <AppButton variant="secondary" @click="close">{{ t("settings.close") }}</AppButton>
      </footer>
    </section>
  </div>
</template>
