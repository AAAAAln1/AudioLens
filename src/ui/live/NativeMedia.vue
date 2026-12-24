<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { canSendMedia, mediaTime, type MediaAction } from "../../app/live/nativeMedia";
import type { NativeSnapshot } from "../../app/live/nativeProtocol";
import { errors } from "../../core/live/protocol";
import { mediaText as m } from "../i18n/catalog/nativeMedia";
import { nativeText as n } from "../i18n/catalog/native";

const props = defineProps<{
  snapshot: NativeSnapshot;
  output: string;
  pending: MediaAction | undefined;
  busy: boolean;
  error: keyof typeof errors | "NETWORK" | "UNCONFIRMED" | "";
}>();
const emit = defineEmits<{ media: [action: MediaAction] }>();
const p = computed(() => props.snapshot.playback!);
const demo = { operation: "loadMedia", source: "demo" } as const;
const file = { operation: "loadMedia", source: "file" } as const;
const pause = { operation: "pauseMedia" } as const;
const play = { operation: "playMedia" } as const;
const unload = { operation: "unloadMedia" } as const;
const loop = computed<MediaAction>(() => ({ operation: "loopMedia", loop: !p.value.loop }));
function allowed(action: MediaAction) {
  return !props.pending && (!props.busy || action.operation === "pauseMedia") && canSendMedia(props.snapshot, action);
}
function send(action: MediaAction) {
  if (allowed(action)) emit("media", action);
}
const failure = computed(() => {
  const code = props.error;
  return code && code !== "NETWORK" && code !== "UNCONFIRMED" ? `${code} · ${errors[code]}` : m.unconfirmed;
});
// 普通音轨按帧定位。超出安全整数时仅缩放滑块刻度，帧地址始终用整数计算。
const last = computed(() => BigInt(p.value.duration) - 1n);
const ticks = computed(() =>
  last.value > BigInt(Number.MAX_SAFE_INTEGER) ? 1000000n : last.value > 0n ? last.value : 1n,
);
const draft = ref<string>();
const slider = computed(() => {
  if (draft.value !== undefined) return draft.value;
  if (last.value <= 0n) return "0";
  const pos = BigInt(p.value.position);
  return String(pos > last.value ? ticks.value : (pos * ticks.value) / last.value);
});
const time = (frames: string) => mediaTime(frames, props.snapshot.rate);
const target = (tick: string) => String((BigInt(tick) * last.value) / ticks.value);
function seek(event: Event) {
  const position = target((event.target as HTMLInputElement).value);
  draft.value = undefined;
  send({ operation: "seekMedia", position });
}
watch(
  () => [props.snapshot.epoch, p.value.version, props.snapshot.emergency, props.snapshot.recording].join("/"),
  () => {
    draft.value = undefined;
  },
);
</script>
<template>
  <section class="lv-panel native-media" data-testid="native-media">
    <div class="lv-line">
      <h2>{{ m.title }}</h2>
      <strong data-testid="native-media-state" role="status">{{ m.states[p.state] }}</strong>
    </div>
    <p>{{ m.source }} · {{ m.sources[p.source] }}</p>
    <p data-testid="native-active-output">{{ n.activeOutput }} · {{ output }}</p>
    <p v-if="p.outputSuppressed" role="alert" class="lv-note">{{ m.suppressed }}</p>
    <p v-if="p.error" role="alert">{{ p.error }} · {{ m[p.error] }}</p>
    <div class="lv-line">
      <button class="lv-primary" data-testid="native-media-demo" :disabled="!allowed(demo)" @click="send(demo)">
        {{ m.demo }}
      </button>
      <button data-testid="native-media-file" :disabled="!allowed(file)" @click="send(file)">{{ m.file }}</button>
    </div>
    <label>
      <span>{{ m.position }} {{ time(p.position) }} / {{ m.duration }} {{ time(p.duration) }}</span>
      <input
        type="range"
        class="lv-seek"
        data-testid="native-media-seek"
        min="0"
        :max="String(ticks)"
        step="1"
        :value="slider"
        :aria-label="m.seek"
        :aria-valuetext="time(draft === undefined ? p.position : target(draft))"
        :disabled="!allowed({ operation: 'seekMedia', position: '0' })"
        @input="draft = ($event.target as HTMLInputElement).value"
        @change="seek"
        @pointercancel="draft = undefined"
      />
      <output v-if="draft !== undefined">{{ time(target(draft)) }}</output>
    </label>
    <div class="lv-line">
      <button data-testid="native-media-pause" :disabled="!allowed(pause)" @click="send(pause)">{{ m.pause }}</button>
      <button data-testid="native-media-play" :disabled="!allowed(play)" @click="send(play)">
        {{ p.state === "ended" ? m.restart : m.play }}
      </button>
      <button data-testid="native-media-loop" :aria-pressed="p.loop" :disabled="!allowed(loop)" @click="send(loop)">
        {{ m.loop }}
      </button>
      <button data-testid="native-media-unload" :disabled="!allowed(unload)" @click="send(unload)">
        {{ m.unload }}
      </button>
    </div>
    <p v-if="pending" role="status">
      {{ pending.operation === "loadMedia" && pending.source === "file" ? m.picker : n.pending }}
    </p>
    <p v-if="error" role="alert">{{ failure }}</p>
    <p v-if="snapshot.recording !== 'off'">{{ m.recording }}</p>
    <p v-if="p.state !== 'empty'">{{ m.leave }}</p>
    <p v-if="p.underruns">{{ m.underruns }} · {{ p.underruns }}</p>
    <slot />
  </section>
</template>
<style scoped>
.native-media {
  font-variant-numeric: tabular-nums;
}
.native-media strong {
  color: var(--accent);
}
</style>
