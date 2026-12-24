<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { AGENT_CONFIG } from "../../../app/agent-config";
import { activeId, currentModel, refreshModels } from "../../../app/agent-models";
import { CUSTOM_EFFORTS } from "../../../core/llm/models";
import Icon from "../../primitives/Icon.vue";
import { t } from "../../i18n/zh-CN";
import ModelList from "./ModelList.vue";

const props = defineProps<{ disabled: boolean }>();
const live = inject("liveAssistant", false);
const emit = defineEmits<{ open: [id: string] }>();
const trigger = ref<HTMLButtonElement>();
const menu = ref<HTMLElement>();
const open = ref(false);
const position = ref({});
const label = computed(() => currentModel.value?.name ?? t("models.select"));
const effort = computed(() => {
  const level = AGENT_CONFIG.reasoningEffort;
  return level && activeId.value ? CUSTOM_EFFORTS[level] : "";
});

function place() {
  if (!open.value || !trigger.value) return;
  const box = trigger.value.getBoundingClientRect();
  if (box.width === 0) return close(false);
  const width = Math.min(364, window.innerWidth - 20);
  const bottom = Math.min(window.innerHeight - 180, window.innerHeight - box.top + 8);
  position.value = {
    left: `${Math.max(10, Math.min(box.left, window.innerWidth - width - 10))}px`,
    bottom: `${Math.max(10, bottom)}px`,
    width: `${width}px`,
    maxHeight: `${window.innerHeight - bottom - 12}px`,
  };
}
function close(focus = true) {
  open.value = false;
  if (focus) trigger.value?.focus({ preventScroll: true });
}
function outside(event: Event) {
  if (!open.value || menu.value?.contains(event.target as Node) || trigger.value?.contains(event.target as Node))
    return;
  close(false);
}
async function toggle() {
  if (open.value) return close();
  open.value = true;
  place();
  void refreshModels();
  await nextTick();
  const current = menu.value?.querySelector<HTMLButtonElement>(".model-row__choice[aria-pressed=true]");
  (current ?? menu.value?.querySelector<HTMLButtonElement>("button"))?.focus();
}
function keydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.stopPropagation();
    close();
    return;
  }
  if (!menu.value || !["ArrowDown", "ArrowUp"].includes(e.key)) return;
  if (e.target instanceof HTMLInputElement && e.key === "ArrowUp") return;
  e.preventDefault();
  const items = Array.from(menu.value.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  if (e.target instanceof HTMLInputElement) {
    menu.value.querySelector<HTMLButtonElement>(".model-row__choice")?.focus();
    return;
  }
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(index + items.length + (e.key === "ArrowDown" ? 1 : -1)) % items.length]?.focus();
}
watch(
  () => props.disabled,
  (value) => {
    if (value) close(false);
  },
);
onMounted(() => {
  if (!live || activeId.value) void refreshModels();
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("focusin", outside, true);
  window.addEventListener("resize", place);
  window.addEventListener("scroll", place, true);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", outside, true);
  document.removeEventListener("focusin", outside, true);
  window.removeEventListener("resize", place);
  window.removeEventListener("scroll", place, true);
});
</script>

<template>
  <button
    ref="trigger"
    type="button"
    data-testid="model-picker"
    class="model-picker"
    :disabled="disabled"
    :aria-expanded="open"
    aria-haspopup="dialog"
    :title="label"
    @click="toggle"
    @keydown.down.prevent="toggle"
    @keydown.esc.stop="close()"
  >
    <Icon name="agent" /><span>{{ label }}</span
    ><small v-if="effort">{{ effort }}</small
    ><Icon :name="open ? 'chevron-down' : 'chevron-up'" :size="14" />
  </button>
  <Teleport to="body">
    <div v-if="open" class="model-popup__shade" aria-hidden="true" />
    <div
      v-if="open"
      ref="menu"
      class="model-popup"
      :class="{ 'dawn-theme': live }"
      :style="position"
      role="dialog"
      :aria-label="t('models.select')"
      @keydown="keydown"
    >
      <ModelList
        compact
        @open="
          close();
          emit('open', $event);
        "
        @selected="close()"
      />
    </div>
  </Teleport>
</template>
