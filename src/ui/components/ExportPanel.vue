<script setup lang="ts">
/**
 * 同一份正式结果，按原素材提供视频或音频导出。
 */
import { computed, inject, ref } from "vue";
import { videoKey } from "../../app/video-session";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
const video = inject(videoKey, null);
const picture = computed(() => video?.source.value?.probe.videoStreams[0]);
const poster = computed(() => video?.source.value?.poster);
const resolution = computed(() => `${picture.value?.width}×${picture.value?.height}`);
const expanded = ref(false);

const props = defineProps<{
  fileName: string;
  disabled?: boolean;
  prioritizeListening?: boolean;
  compact?: boolean;
}>();

const emit = defineEmits<{
  "export-wav": [];
  "export-params": [];
}>();
</script>

<template>
  <section
    class="card export-panel"
    :class="{ 'export-panel--video': video?.source.value }"
    aria-labelledby="export-panel-title"
  >
    <h2 id="export-panel-title" class="visually-hidden">
      {{ t("export.title") }}
    </h2>
    <div class="export-panel__buttons" :class="{ 'export-panel__buttons--video': video?.source.value }">
      <div v-if="compact && picture" class="export-panel__spec" :class="{ 'export-panel__spec--poster': poster }">
        <img v-if="poster" :src="poster" alt="" />
        <div>
          <strong>{{ t("video.keep") }}</strong> <small>{{ resolution }}</small>
        </div>
        <span>{{ t("video.exportSound") }}</span>
      </div>
      <AppButton
        v-if="video?.source.value"
        :variant="props.prioritizeListening ? 'secondary' : 'primary'"
        class="video-key"
        data-testid="export-video"
        :title="video.outputName.value"
        :disabled="props.disabled || !video.available.value"
        @click="video.request"
      >
        <svg
          aria-hidden="true"
          width="24"
          height="20"
          viewBox="0 0 24 20"
          fill="currentColor"
          shape-rendering="crispEdges"
        >
          <path
            fill-rule="evenodd"
            d="M0 1h24v18H0zM2 3v3h2V3zm0 5v3h2V8zm0 5v3h2v-3zM6 3v14h12V3zm14 0v3h2V3zm0 5v3h2V8zm0 5v3h2v-3z"
          />
          <path d="M10 6h2v2h2v1h2v2h-2v1h-2v2h-2z" />
        </svg>
        {{ t("video.export") }}
      </AppButton>
      <button
        v-if="compact"
        type="button"
        class="export-panel__more"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        {{ t("video.other") }}<span aria-hidden="true">{{ expanded ? "−" : "+" }}</span>
      </button>
      <AppButton
        v-if="!compact || expanded"
        :variant="video?.source.value ? 'ghost' : props.prioritizeListening ? 'secondary' : 'primary'"
        size="lg"
        icon="import"
        :title="`${props.fileName}-audiolens.wav · ${t('export.wavHint')}`"
        :disabled="props.disabled"
        @click="emit('export-wav')"
      >
        {{ t("verify.downloadWav") }}
      </AppButton>
      <AppButton
        v-if="!compact || expanded"
        variant="ghost"
        size="md"
        icon="file"
        :title="`${props.fileName}-params.json · ${t('export.paramsHint')}`"
        :disabled="props.disabled"
        @click="emit('export-params')"
      >
        {{ t("verify.downloadParams") }}
      </AppButton>
    </div>
    <div class="visually-hidden">
      <p>{{ props.fileName }}-audiolens.wav · {{ t("export.wavHint") }}</p>
      <p>{{ props.fileName }}-params.json · {{ t("export.paramsHint") }}</p>
    </div>
  </section>
</template>
