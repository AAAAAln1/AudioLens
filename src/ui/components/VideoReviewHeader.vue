<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { monitorKey } from "../../app/monitor";
import { videoKey } from "../../app/video-session";
import { readPeakColumns } from "../../core/visual/peaks";
import { t } from "../i18n/zh-CN";
import PixelIcon from "../primitives/PixelIcon.vue";
import VideoMonitor from "./VideoMonitor.vue";

defineProps<{ rate?: number | undefined }>();
const tools = defineModel<boolean>("tools", { required: true });
const monitor = inject(monitorKey, null);
const video = inject(videoKey, null);
const film = computed(() => video?.source.value);
const header = ref<HTMLElement>();
const paired = ref(false);
const picture = ref(false);
const track = computed(() => monitor?.value?.transport.value.track ?? "A");
const playing = computed(() => monitor?.value?.transport.value.playing);
let observer: ResizeObserver | undefined;
onMounted(() => {
  if (!header.value || typeof ResizeObserver === "undefined") return;
  // 以中间工作区的可用宽度判断，展开助手或拖动侧栏也能正确切换。
  observer = new ResizeObserver(([entry]) => {
    paired.value = (entry?.contentRect.width ?? 0) >= 640;
  });
  observer.observe(header.value);
});
onBeforeUnmount(() => observer?.disconnect());
function togglePicture() {
  picture.value = !picture.value;
  if (picture.value) tools.value = false;
}
function toggleTools() {
  tools.value = !tools.value;
  picture.value = false;
}
// 将当前原声的能量分布画进关卡天际线，直接复用分级缓存。
const skyline = computed(() => {
  const peaks = monitor?.value?.originalPeaks.value;
  if (!peaks) return "";
  const { rms } = readPeakColumns(peaks, 0, 0, peaks.length, 64);
  const peak = Math.max(0.001, ...rms);
  return rms
    .map((level, i) => {
      const h = Math.round((19 * level) / peak) + 1;
      return `M${i * 4} 21v-${h}h2v${2 * h}h-2z`;
    })
    .join("");
});
</script>

<template>
  <header
    ref="header"
    class="finish"
    :data-track="track"
    :class="{ 'finish--playing': playing, 'finish--pair': paired && !tools }"
  >
    <div class="finish__copy">
      <div class="finish__stage" lang="en"><PixelIcon name="flag" /> STAGE 04</div>
      <h2 class="console__context-title" tabindex="-1">
        <span class="visually-hidden">{{ t("verify.title") }}</span>
        <svg viewBox="-3 -1 101 25" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">
          <defs>
            <g id="finish-type">
              <path
                d="M0 2h10v4H9v4H8v2h1v2h1v5H7v-2H6v-2H5v2H4v2H2v2H0v-5h1v-2h2v-2h1v-2H3V9H2V8H0V5h3v1h1v1h1V5H0zM16 0h4v4h2v3h-2v13h-1v1h-6v-3h3V7h-6V4h6zM10 9h3v2h1v4h-3v-3h-1z"
              />
              <path
                transform="translate(24)"
                d="M1 0h4v6h4v3H5v7h2v-1h3v4H7v1H4v1H0v-4h1zM11 0h4v7h1V6h2V4h3v5h-2v1h-2v1h-2v6h3v-4h3v7h-1v1h-8v-1h-1z"
              />
              <g fill="#7cf0ff">
                <path
                  transform="translate(48)"
                  d="M1 0h18v7H5v1h12V7h4v3h-1v1H2v-1H1V4h14V3H1zM13 11h4v1h4v3h-4v5h-1v1H9v-3h4v-3H0v-3h13zM2 16h4v1h1v3H4v-1H3v-1H2z"
                />
                <path transform="translate(72)" d="M8 0h5v7h4V2h4v9h-8v6h4v-5h4v9H0v-9h4v5h4v-6H0V2h4v5h4z" />
              </g>
            </g>
            <clipPath id="finish-slice"><path d="M-3 6h38v2H-3zM61 14h36v1H61z" /></clipPath>
            <clipPath id="finish-face">
              <path clip-rule="evenodd" d="M-4 -1h103v24H-4zM-3 6h38v2H-3zM61 14h36v1H61z" />
            </clipPath>
          </defs>
          <use href="#finish-type" clip-path="url(#finish-face)" />
          <g clip-path="url(#finish-slice)" class="finish__cut">
            <use href="#finish-type" x="2" fill="#f77bb8" />
            <use href="#finish-type" x="-1" />
          </g>
          <path fill="#ff95cd" d="M-3 7h3v1h-3zm94 7h6v1h-6z" />
        </svg>
      </h2>
    </div>
    <svg class="finish__skyline" viewBox="0 0 256 42" aria-hidden="true" shape-rendering="crispEdges">
      <path :d="skyline" fill="#72e6ff" />
      <path :d="skyline" transform="translate(1 2)" fill="#f87edb" />
    </svg>
    <div class="finish__deck" aria-hidden="true">
      <div class="finish__flag"></div>
      <div class="finish__cat"></div>
      <PixelIcon name="note" /><PixelIcon name="star" />
    </div>
    <div class="finish__switches">
      <button v-if="!paired" type="button" class="finish__preview" :aria-pressed="picture" @click="togglePicture">
        {{ t(picture ? "video.showWave" : "video.showFilm") }}
      </button>
      <button type="button" class="finish__tools" :aria-expanded="tools" @click="toggleTools">
        <PixelIcon name="studio" /> {{ t(tools ? "video.collapse" : "video.tools") }}
      </button>
    </div>
  </header>
  <figure v-if="film && !tools && (paired || picture)" class="film-screen" :class="{ 'film-screen--solo': !paired }">
    <figcaption>
      <strong>{{ t("video.picture") }}</strong>
      <span :data-track="track">{{ t("video.monitor") }} · {{ track }} {{ t(`verify.track${track}`) }}</span>
    </figcaption>
    <VideoMonitor :file="film.file" :poster="film.poster ?? ''" :sample-rate="rate ?? 48000" />
  </figure>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .finish--playing .finish__cat {
    animation: cat-pulse 840ms steps(2) infinite;
  }
  .finish--playing .finish__deck svg {
    animation: film-cut 600ms steps(2) infinite;
  }
  .finish--playing .finish__cut {
    animation: finish-cut 2.4s steps(1) infinite;
  }
  .finish--playing .finish__flag {
    animation: finish-flag 840ms steps(3) infinite;
    transform-origin: left bottom;
  }
}
@keyframes finish-cut {
  5%,
  89% {
    transform: translateX(-2px);
  }
  10%,
  95% {
    transform: translateX(0);
  }
}
@keyframes finish-flag {
  50% {
    transform: rotate(7deg);
  }
}
</style>
