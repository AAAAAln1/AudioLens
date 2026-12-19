<script setup lang="ts">
/**
 * 工作区内置音频播放器：播放、暂停、进度拖动、音量调节。
 *
 * 使用原生 audio 元素，不打开新窗口，不影响工作区其他文件类型。
 */
import { monitorKey } from "../../app/monitor";
import { inject, computed, onBeforeUnmount, ref, watch } from "vue";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";

const props = defineProps<{
  /** 音频地址（object URL）。 */
  src: string;
  /** 文件名。 */
  fileName: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

const monitor = inject(monitorKey, null);
let generation = 0;
const audio = ref<HTMLAudioElement | null>(null);
const playing = ref(false);
const currentTime = ref(0);
const duration = ref(0);
const volume = ref(1);
const error = ref<string | null>(null);

const progressMax = computed<number>(() =>
  Number.isFinite(duration.value) && duration.value > 0 ? duration.value : 0,
);

/**
 * 格式化秒数。
 *
 * @param value 秒
 * @returns mm:ss
 */
function formatTime(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return "0:00";
  }
  const total = Math.floor(value);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * 播放或暂停。
 */
async function toggle(): Promise<void> {
  const element = audio.value;
  if (!element) {
    return;
  }
  if (element.paused) {
    try {
      monitor?.value?.controller.pause();
      const owner = ++generation;
      await element.play();
      if (generation !== owner) element.pause();
    } catch {
      error.value = t("workspace.playerError");
    }
  } else {
    element.pause();
  }
}

/**
 * 进度拖动。
 *
 * @param event 事件
 */
function seek(event: Event): void {
  const element = audio.value;
  if (!element) {
    return;
  }
  const value = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(value)) {
    return;
  }
  element.currentTime = value;
  currentTime.value = value;
}

/**
 * 音量调节。
 *
 * @param event 事件
 */
function changeVolume(event: Event): void {
  const element = audio.value;
  const value = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(value)) {
    return;
  }
  volume.value = Math.min(1, Math.max(0, value));
  if (element) {
    element.volume = volume.value;
  }
}

/**
 * 元数据就绪。
 */
function onLoaded(): void {
  const element = audio.value;
  if (!element) {
    return;
  }
  duration.value = Number.isFinite(element.duration) ? element.duration : 0;
  element.volume = volume.value;
  error.value = null;
}

/**
 * 时间更新。
 */
function onTimeUpdate(): void {
  const element = audio.value;
  if (element) {
    currentTime.value = element.currentTime;
  }
}

watch(
  () => props.src,
  () => {
    generation++;
    audio.value?.pause();
    playing.value = false;
    currentTime.value = 0;
    duration.value = 0;
    error.value = null;
  },
);

onBeforeUnmount(() => {
  generation++;
  const element = audio.value;
  if (element) {
    element.pause();
    element.removeAttribute("src");
  }
});
</script>

<template>
  <section class="card workspace-player" aria-labelledby="workspace-player-title" data-testid="workspace-player">
    <header class="workspace-player__header">
      <h3 id="workspace-player-title" class="workspace-player__title">{{ t("workspace.player") }}</h3>
      <span class="workspace-player__name" :title="props.fileName">{{ props.fileName }}</span>
      <AppButton size="sm" variant="ghost" icon="close" :aria-label="t('workspace.playerClose')" @click="emit('close')">
        {{ t("workspace.playerClose") }}
      </AppButton>
    </header>

    <audio
      ref="audio"
      class="workspace-player__audio"
      :src="props.src"
      preload="metadata"
      @loadedmetadata="onLoaded"
      @timeupdate="onTimeUpdate"
      @play="playing = true"
      @pause="playing = false"
      @ended="playing = false"
      @error="error = t('workspace.playerError')"
    />

    <div class="workspace-player__controls">
      <AppButton
        size="sm"
        variant="primary"
        :icon="playing ? 'pause' : 'play'"
        :aria-label="playing ? t('workspace.pause') : t('workspace.play')"
        data-testid="workspace-player-toggle"
        @click="toggle"
      >
        {{ playing ? t("workspace.pause") : t("workspace.play") }}
      </AppButton>

      <span class="workspace-player__time">{{ formatTime(currentTime) }}</span>
      <input
        class="workspace-player__seek"
        type="range"
        min="0"
        :max="progressMax"
        step="0.01"
        :value="currentTime"
        :aria-label="t('workspace.seek')"
        data-testid="workspace-player-seek"
        :disabled="progressMax === 0"
        @input="seek"
      />
      <span class="workspace-player__time">{{ formatTime(duration) }}</span>

      <label class="workspace-player__volume">
        <span class="visually-hidden">{{ t("workspace.volume") }}</span>
        <input
          type="range"
          min="0"
          max="1"
          step="0.01"
          :value="volume"
          :aria-label="t('workspace.volume')"
          data-testid="workspace-player-volume"
          @input="changeVolume"
        />
      </label>
    </div>

    <p v-if="error" class="workspace-player__error" role="alert">{{ error }}</p>
  </section>
</template>
