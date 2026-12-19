<script setup lang="ts">
/**
 * 拖拽区：文件选择、拖放、格式与大小校验、样片入口。
 */
import { ref } from "vue";
import { isSupportedFileName, MEDIA_ACCEPT } from "../../app/audio-decode";
import { prewarmVideo } from "../../app/video-jobs";
import { prefetchSampleAsset } from "../../app/sample-loader";
import { sampleAssetPath, type SampleName } from "../../core/audio/samples";
import { t } from "../i18n/zh-CN";
import type { UiError } from "../types";
import AppButton from "../primitives/AppButton.vue";
import Divider from "../primitives/Divider.vue";
import StartStage from "./StartStage.vue";

const props = withDefaults(
  defineProps<{
    disabled?: boolean;
    landing?: boolean;
    fileName?: string | null;
  }>(),
  { disabled: false, fileName: null },
);

const emit = defineEmits<{
  select: [file: File];
  sample: [name: SampleName];
  error: [error: UiError];
}>();

const inputId = "audiolens-file-input";
const dragging = ref(false);
const input = ref<HTMLInputElement | null>(null);

const samples: readonly { name: SampleName; label: string }[] = [{ name: "promo", label: t("import.sample.promo") }];

/**
 * 校验并发出文件。
 *
 * @param file 文件
 */
function accept(file: File): void {
  if (!isSupportedFileName(file.name)) {
    emit("error", { code: "UNSUPPORTED_FORMAT", message: t("import.formats") });
    return;
  }
  emit("select", file);
}

/**
 * 处理文件选择。
 *
 * @param event 事件
 */
function onChange(event: Event): void {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (file) {
    accept(file);
  }
  target.value = "";
}

/**
 * 打开系统文件选择器。
 */
function chooseFile(): void {
  if (!props.disabled) {
    input.value?.click();
  }
}

/**
 * 拖入。
 *
 * @param event 拖拽事件
 */
function onDragOver(event: DragEvent): void {
  // 始终阻止默认行为：否则浏览器会把文件当作导航目标，drop 也可能不触发。
  event.preventDefault();
  if (props.disabled) {
    return;
  }
  dragging.value = true;
}

/**
 * 拖出。
 */
function onDragLeave(event: DragEvent): void {
  if (
    event.relatedTarget instanceof Node &&
    event.currentTarget instanceof Node &&
    event.currentTarget.contains(event.relatedTarget)
  )
    return;
  dragging.value = false;
}

/**
 * 放下文件。
 *
 * @param event 拖拽事件
 */
function onDrop(event: DragEvent): void {
  // 关键：必须阻止 drop 的默认行为，否则浏览器会新开窗口播放拖入的音频/视频。
  event.preventDefault();
  dragging.value = false;
  if (props.disabled) {
    return;
  }
  const file = event.dataTransfer?.files?.[0];
  if (file) {
    accept(file);
  }
}

/**
 * 选择样片。
 *
 * @param name 样片名
 */
function chooseSample(name: SampleName): void {
  if (!props.disabled) {
    emit("sample", name);
  }
}

/**
 * 样片意图预热：悬停/聚焦/触摸样片入口时并行拉取内核与样片文件。
 *
 * @param name 样片名
 */
function warmSample(name: SampleName): void {
  if (props.disabled) return;
  prewarmVideo();
  prefetchSampleAsset(sampleAssetPath(name));
}
</script>

<template>
  <section
    class="drop-zone"
    :class="{ 'drop-zone--active': dragging, 'start-stage': landing }"
    aria-labelledby="drop-zone-hint"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <input
      :id="inputId"
      ref="input"
      class="visually-hidden"
      type="file"
      tabindex="-1"
      :accept="MEDIA_ACCEPT"
      :disabled="props.disabled"
      :aria-label="t('dropzone.inputLabel')"
      @change="onChange"
    />
    <StartStage
      v-if="landing"
      :disabled="props.disabled"
      :dragging="dragging"
      @choose="chooseFile"
      @demo="chooseSample('promo')"
      @warm="warmSample('promo')"
    />
    <template v-else>
      <div class="drop-zone__main">
        <span class="lens-seal" aria-hidden="true"></span>
        <p id="drop-zone-hint" class="drop-zone__hint">
          {{ dragging ? t("import.dropActive") : t("ink.open") }}
        </p>
        <p v-if="props.fileName" class="drop-zone__current">{{ t("import.currentFile") }}：{{ props.fileName }}</p>
        <AppButton
          class="drop-zone__choose"
          variant="primary"
          size="lg"
          icon="import"
          :disabled="props.disabled"
          @click="chooseFile"
        >
          {{ t("import.chooseFile") }}
        </AppButton>
      </div>

      <Divider />

      <div class="drop-zone__samples" data-testid="showcase">
        <p class="drop-zone__samples-label">
          {{ t("landing.demo") }}
        </p>
        <div class="drop-zone__sample-list">
          <AppButton
            v-for="sample in samples"
            :key="sample.name"
            variant="secondary"
            icon="play"
            size="sm"
            :disabled="props.disabled"
            @pointerenter="warmSample(sample.name)"
            @focus="warmSample(sample.name)"
            @touchstart="warmSample(sample.name)"
            @click="chooseSample(sample.name)"
          >
            {{ sample.label }}
          </AppButton>
        </div>
      </div>

      <p class="drop-zone__formats">
        {{ t("import.formats") }}
      </p>
    </template>
  </section>
</template>
