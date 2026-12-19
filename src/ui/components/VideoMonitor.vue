<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from "vue";
import { monitorKey } from "../../app/monitor";
import { t } from "../i18n/zh-CN";

const props = defineProps<{ file: File; sampleRate: number; poster: string }>();
const monitor = inject(monitorKey, null);
const screen = ref<HTMLVideoElement>();
const ready = ref(false);
const time = computed(() => (monitor?.value?.state.value.playheadSample ?? 0) / props.sampleRate);
const running = computed(() => monitor?.value?.transport.value.playing ?? false);
const rate = computed(() => monitor?.value?.transport.value.rate ?? 1);
// 停止回零时显示代表帧。播放、暂停或拖动到非零位置时显示真实播放头。
const visible = computed(() => ready.value && (running.value || time.value > 0));

// 声音只由原监听器输出。画面跟随播放头，遇到循环、跳转和变速时校准。
function follow() {
  const media = screen.value;
  if (!media || !ready.value || !Number.isFinite(time.value)) return;
  const target = Math.min(media.duration, time.value);
  if (!Number.isFinite(target)) return;
  if (Math.abs(media.currentTime - target) > (running.value ? 0.12 : 0.01)) media.currentTime = target;
  if (media.playbackRate !== rate.value) media.playbackRate = rate.value;
  if (!running.value || target >= media.duration) {
    if (!media.paused) media.pause();
  } else if (media.paused) {
    const file = props.file;
    void media.play().catch((error: Error) => {
      if (error.name !== "AbortError" && media === screen.value && file === props.file) ready.value = false;
    });
  }
}

watch([time, running, rate, ready], follow);
onMounted(() => {
  // 仅借用浏览器可解码的本地画面，预览失败不影响音轨处理和 MP4 导出。
  watch(
    () => props.file,
    (file, _, cleanup) => {
      const media = screen.value;
      if (!media || typeof URL.createObjectURL !== "function") return;
      ready.value = false;
      const url = URL.createObjectURL(file);
      media.muted = true;
      media.src = url;
      cleanup(() => {
        media.pause();
        media.removeAttribute("src");
        media.load();
        URL.revokeObjectURL(url);
      });
    },
    { immediate: true },
  );
});
</script>

<template>
  <div class="video-monitor">
    <template v-if="!visible && poster">
      <img :src="poster" :alt="t('video.picture')" />
      <span class="video-monitor__still">{{ t("video.poster") }}</span>
    </template>
    <div v-else-if="!visible" class="video-monitor__file">
      <svg width="38" height="32" viewBox="0 0 24 20" fill="currentColor" aria-hidden="true">
        <path fill-rule="evenodd" d="M0 0h24v20H0zM3 3v14h18V3zM9 5v10l8-5z" />
      </svg>
      {{ file.name.split(".").pop()?.toUpperCase() }}
    </div>
    <video
      v-show="visible"
      ref="screen"
      muted
      playsinline
      disablepictureinpicture
      disableremoteplayback
      preload="auto"
      :aria-label="t('video.picture')"
      @loadeddata="ready = !!screen?.videoWidth"
      @error="ready = false"
    ></video>
  </div>
</template>

<style scoped>
.video-monitor {
  background: #07081d;
  position: relative;
  margin: 4px 4px 16px;
  box-shadow:
    -3px 0 #75e8ff,
    3px 0 #fb91d0,
    0 5px #393e7a;
}
.video-monitor::before,
.video-monitor::after {
  content: "";
  display: block;
  height: 5px;
  margin: 0 6px;
  border-block: 3px solid #07081d;
  background: repeating-linear-gradient(90deg, #818ac1 0 8px, transparent 8px 16px);
}
.video-monitor video,
.video-monitor img {
  width: 100%;
  aspect-ratio: 16 / 9;
  display: block;
  object-fit: contain;
}
.video-monitor__still {
  position: absolute;
  bottom: 12px;
  right: 4px;
  background: #070821e6;
  padding: 2px 6px;
  font-size: 12px;
  color: white;
}
.video-monitor__file {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  aspect-ratio: 16 / 9;
  background:
    linear-gradient(115deg, #101035e0, #112057a6),
    var(--night-sky) center/cover;
  font: 700 18px var(--font-mono);
  color: #78eaff;
}
</style>
