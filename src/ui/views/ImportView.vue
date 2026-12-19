<script setup lang="ts">
/**
 * 首页和工作台共用同一个文件选择器与样片加载流程。
 */
import type { SampleName } from "../../core/audio/samples";
import { t } from "../i18n/zh-CN";
import type { ProgressInfo, UiError } from "../types";
import DropZone from "../components/DropZone.vue";
import PrivacyNotice from "../components/PrivacyNotice.vue";
import ProgressOverlay from "../components/ProgressOverlay.vue";
import PixelIcon from "../primitives/PixelIcon.vue";

const props = withDefaults(
  defineProps<{
    disabled?: boolean;
    landing?: boolean;
    decoding?: boolean;
    progress?: ProgressInfo | null;
    fileName?: string | null;
  }>(),
  { disabled: false, decoding: false, progress: null, fileName: null },
);

const emit = defineEmits<{
  select: [file: File];
  sample: [name: SampleName];
  error: [error: UiError];
}>();
</script>

<template>
  <section class="view view--import" :class="{ 'start-screen': landing }" aria-labelledby="import-view-title">
    <span id="import-view-title" class="visually-hidden">{{ t("import.title") }}</span>
    <DropZone
      :landing="!!landing"
      :disabled="props.disabled"
      :file-name="props.fileName"
      @select="(file) => emit('select', file)"
      @sample="(name) => emit('sample', name)"
      @error="(error) => emit('error', error)"
    />

    <footer v-if="landing" class="stage-route">
      <ol class="stage-route__path" :aria-label="t('landing.flow')">
        <li v-for="n in 4" :key="n" class="stage-route__stop" :aria-current="n === 1 ? 'step' : false">
          <span class="stage-route__badge" aria-hidden="true"></span>
          <div class="stage-route__copy">
            <h3>
              <span class="stage-route__index">0{{ n }}</span>
              {{ t(`landing.step${n}`) }}
            </h3>
            <p>{{ t(`landing.detail${n}`) }}</p>
          </div>
        </li>
      </ol>
      <p class="stage-route__privacy"><PixelIcon name="lock" />{{ t("import.privacy") }}</p>
    </footer>
    <template v-else>
      <p class="view__note">{{ t("ink.capacity") }}</p>
      <PrivacyNotice />
    </template>

    <ProgressOverlay v-if="props.decoding && props.progress" :progress="props.progress" />
  </section>
</template>
