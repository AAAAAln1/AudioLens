<script setup lang="ts">
/**
 * 阶段进度遮罩：处理中显示阶段名与百分比，可取消。
 */
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { videoKey } from "../../app/video-session";
import { t } from "../i18n/zh-CN";
import type { ProgressInfo } from "../types";
import AppButton from "../primitives/AppButton.vue";
import InlineProgress from "../primitives/InlineProgress.vue";

const props = withDefaults(
  defineProps<{
    progress: ProgressInfo;
    cancellable?: boolean;
  }>(),
  { cancellable: false },
);

const emit = defineEmits<{
  cancel: [];
}>();
const video = inject(videoKey, null);
const reading = computed(() => !video?.exporting.value && video?.progress.value);

const stageLabel = computed(() => {
  const name = props.progress.stageName;
  return name === t("studio.chunkStage") ? t("studio.chunk") : name;
});
const percent = computed<number>(() => {
  if (props.progress.totalStages <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round((props.progress.completedStages / props.progress.totalStages) * 100)));
});

const panel = ref<HTMLElement>();
let previous: HTMLElement | null = null;
onMounted(() => {
  previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  panel.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  if (!panel.value?.contains(document.activeElement)) return;
  const fallback = panel.value.closest("main")?.querySelector<HTMLElement>(".console__context-title");
  const target =
    previous?.isConnected && previous !== document.body && !previous.matches(":disabled") ? previous : fallback;
  target?.focus({ preventScroll: true });
});

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Tab") {
    event.preventDefault();
    panel.value?.querySelector("button")?.focus();
  }
  if (event.key === "Escape" && props.cancellable) emit("cancel");
}
</script>

<template>
  <div class="progress-overlay" @keydown.stop="onKeydown" @mousedown.self.prevent>
    <div
      ref="panel"
      class="progress-overlay__panel"
      tabindex="-1"
      role="dialog"
      aria-modal="true"
      :aria-label="t('progress.label')"
    >
      <div class="progress-overlay__sky">
        <span class="progress-overlay__cat" aria-hidden="true"></span>
        <div role="status" aria-live="polite">
          <p class="progress-overlay__title">{{ t(reading ? "video.loading" : "progress.label") }}</p>
          <strong>{{ reading || stageLabel }}</strong>
        </div>
      </div>
      <div v-if="!reading" class="progress-overlay__readout">
        <span>
          <small>{{ t("studio.progress") }}</small>
          {{ props.progress.completedStages }} / {{ props.progress.totalStages }}
        </span>
        <strong>{{ percent }}<small>%</small></strong>
      </div>
      <InlineProgress
        v-if="!reading"
        class="progress-overlay__bar"
        :value="percent"
        :segments="32"
        :label="t('progress.label')"
      />
      <div v-if="props.cancellable" class="progress-overlay__commands">
        <AppButton class="progress-overlay__cancel" variant="secondary" @click="emit('cancel')">
          {{ t("progress.cancel") }} <kbd aria-hidden="true">Esc</kbd>
        </AppButton>
      </div>
    </div>
  </div>
</template>
