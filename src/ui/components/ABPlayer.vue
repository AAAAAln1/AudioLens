<script setup lang="ts">
/**
 * A/B 播放器：原声与处理后，等响度增益作用于处理后轨道。
 */
import { monitorKey } from "../../app/monitor";
import { formatTime } from "../../core/visual/types";
import { inject, computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useABPlayer } from "../../app/useABPlayer";
import type { AudioContextFactory } from "../../app/player";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import Panel from "../primitives/Panel.vue";

const props = defineProps<{
  before: readonly Float32Array[];
  after: readonly Float32Array[];
  sampleRate: number;
  matchGainDb: number;
  prioritizeListening?: boolean;
  compact?: boolean;
  contextFactory?: AudioContextFactory;
}>();

const shared = inject(monitorKey, null);
const playing = computed(() => shared?.value?.transport.value.playing ?? player.isPlaying.value);
const dragging = ref<number | null>(null);
const head = computed(() => shared?.value?.state.value.playheadSample ?? player.positionSamples.value);
const player = useABPlayer(props.contextFactory);
const errorText = ref<string | null>(null);
const loaded = ref(false);
let loading: Promise<void> | null = null;
let timer: number | null = null;

const duration = computed<number>(() =>
  Math.max(1, shared?.value?.totalSamples.value || player.durationSamples.value || (props.before[0]?.length ?? 0)),
);
const positionText = computed<string>(() => {
  const rate = props.sampleRate > 0 ? props.sampleRate : 48000;
  if (props.compact)
    return `${formatTime(head.value, rate).slice(0, -2)} / ${formatTime(duration.value, rate).slice(0, -2)}`;
  const current = head.value / rate;
  const total = duration.value / rate;
  return t("ab.positionSeconds").replace("{current}", current.toFixed(1)).replace("{total}", total.toFixed(1));
});

const activeTrack = computed<"A" | "B">(() => shared?.value?.transport.value.track ?? player.activeTrack.value);
const emit = defineEmits<{ audition: [] }>();
// 仅实际播放了处理轨才视为试听，点击播放或切到 B 都不足以证明播放成功。
watch([playing, activeTrack], ([running, track]) => {
  if (running && track === "B") emit("audition");
});

/**
 * 加载两路音频；首次播放前才分配 AudioBuffer，避免查看验证页即复制整段音频。
 */
async function load(): Promise<void> {
  if (loading) {
    return loading;
  }
  errorText.value = null;
  loading = (async () => {
    try {
      await player.load(props.before, props.after, props.sampleRate, props.matchGainDb);
      loaded.value = true;
    } catch (error) {
      errorText.value = error instanceof Error ? error.message : t("error.PLAYER_ERROR");
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/**
 * 播放或暂停。
 */
async function toggle(): Promise<void> {
  if (shared) {
    if (playing.value) shared.value?.controller.pause();
    else await shared.value?.play();
    return;
  }
  errorText.value = null;
  try {
    if (!loaded.value) {
      await load();
      if (!loaded.value) {
        return;
      }
    }
    if (player.isPlaying.value) {
      player.pause();
    } else {
      await player.play();
    }
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : t("error.PLAYER_ERROR");
  }
}

/**
 * 切换轨道。
 *
 * @param track 轨道
 */
function switchTrack(track: "A" | "B"): void {
  if (shared) shared.value?.switchTrack(track);
  else player.switchTo(track);
}

/**
 * 定位。
 *
 * @param event 事件
 */
function onSeek(event: Event): void {
  const sample = Number((event.target as HTMLInputElement).value);
  if (dragging.value !== null) {
    dragging.value = sample;
    return;
  }
  if (shared) shared.value?.seek(sample);
  else player.seek(sample);
}

watch(
  () => [props.before, props.after, props.sampleRate, props.matchGainDb],
  () => {
    if (loaded.value) {
      void load();
    }
  },
);

onMounted(() => {
  // 简单视频页优先试听最终导出的声音，不中断已经开始的播放。
  if (props.compact && shared?.value && !playing.value) switchTrack("B");
  if (!shared && typeof window !== "undefined") {
    timer = window.setInterval(() => player.refresh(), 250);
  }
});

onBeforeUnmount(() => {
  if (timer !== null && typeof window !== "undefined") {
    window.clearInterval(timer);
  }
  void player.dispose();
});
</script>

<template>
  <Panel :title="t('verify.ab')">
    <div class="ab-player__tracks" role="group" :aria-label="t('ab.group')" data-tour="ab-switch">
      <button
        type="button"
        class="ab-player__track-button"
        :class="{ 'ab-player__track-button--active': activeTrack === 'A' }"
        :aria-pressed="activeTrack === 'A'"
        @click="switchTrack('A')"
      >
        {{ t("verify.trackA") }}
      </button>
      <button
        type="button"
        class="ab-player__track-button"
        :class="{ 'ab-player__track-button--active': activeTrack === 'B' }"
        :aria-pressed="activeTrack === 'B'"
        @click="switchTrack('B')"
      >
        {{ t("verify.trackB") }}
      </button>
    </div>
    <div class="ab-player__controls">
      <AppButton
        class="ab-player__play"
        :variant="props.prioritizeListening ? 'primary' : 'secondary'"
        :icon="playing ? 'pause' : 'play'"
        @click="toggle"
      >
        {{ playing ? t("verify.pause") : t("verify.play") }}
      </AppButton>
      <div class="ab-player__position" :data-track="activeTrack">
        <label class="visually-hidden" for="ab-position">{{ t("verify.position") }}</label>
        <input
          id="ab-position"
          class="ab-player__position-input"
          type="range"
          min="0"
          :max="duration"
          :value="dragging ?? head"
          :style="{ '--elapsed': `${Math.min(100, ((dragging ?? head) / duration) * 100)}%` }"
          @pointerdown="dragging = head"
          @pointercancel="dragging = null"
          @change="
            dragging = null;
            onSeek($event);
          "
          @pointerup="dragging = null"
          @input="onSeek"
        />
        <p class="ab-player__match">{{ positionText }}</p>
      </div>
    </div>
    <p
      v-if="props.compact"
      class="ab-player__match"
      :title="`${t('verify.matchValue')} ${props.matchGainDb.toFixed(2)} dB`"
    >
      {{ t("video.match") }}
    </p>
    <p v-else class="ab-player__match">
      <span>{{ t("verify.match") }}</span>
      {{ t("verify.matchValue") }} {{ props.matchGainDb.toFixed(2) }} dB
    </p>
    <p v-if="errorText" class="ab-player__error" role="alert">
      {{ errorText }}
    </p>
  </Panel>
</template>
