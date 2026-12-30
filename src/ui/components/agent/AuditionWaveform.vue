<script lang="ts">
const COLUMNS = 96;

/** 按当前轨道的声道峰值绘图。只缓存小路径，不持有已被试听缓存释放的 PCM。 */
export function waveformPath(channels: readonly Float32Array[] | null): string {
  const length = channels?.[0]?.length;
  if (!channels || !length) return "";
  const peaks = new Float32Array(COLUMNS);
  let max = 0;
  for (let bin = 0; bin < COLUMNS; bin++) {
    const from = Math.floor((bin * length) / COLUMNS);
    const to = Math.floor(((bin + 1) * length) / COLUMNS);
    let peak = 0;
    for (const channel of channels) {
      for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(channel[i]!));
    }
    peaks[bin] = peak;
    max = Math.max(max, peak);
  }
  if (!max) return "";
  return Array.from(peaks, (value, i) => {
    const h = Math.round((value / max) * 18);
    return h ? `M${i * 3} ${20 - h}h2v${2 * h}h-2z` : "";
  }).join("");
}
</script>
<script setup lang="ts">
import { computed } from "vue";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";
import type { AuditionProps } from "./useAudition";

const props = defineProps<{
  track: string;
  getAudio: AuditionProps["getAudio"];
  position: number;
  duration: number;
  sampleRate: number;
  timeText: string;
}>();
defineEmits<{ seek: [event: Event] }>();
const cache = new Map<string, string>();
const path = computed(() => {
  const key = props.track;
  const value = cache.get(key) ?? waveformPath(props.getAudio(key));
  cache.set(key, value);
  return value;
});
const progress = computed(() => `${(100 * props.position) / Math.max(1, props.duration)}%`);
function nudge(event: KeyboardEvent) {
  const field = event.currentTarget as HTMLInputElement;
  const direction = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : -1;
  field.valueAsNumber = props.position + direction * Math.round(props.sampleRate * (event.shiftKey ? 1 : 0.1));
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
</script>
<template>
  <div class="audition-wave" :style="{ '--played': progress }">
    <svg viewBox="0 0 287 40" preserveAspectRatio="none" shape-rendering="crispEdges" aria-hidden="true">
      <path :d="path" />
      <path class="audition-wave__played" :d="path" />
    </svg>
    <span class="audition-wave__head" aria-hidden="true" />
    <input
      type="range"
      min="0"
      :max="duration"
      :value="position"
      :aria-label="s.position"
      :aria-valuetext="timeText"
      :title="s.seek"
      @input="$emit('seek', $event)"
      @keydown.left.right.up.down.prevent="nudge"
    />
  </div>
</template>
<style scoped>
.audition-wave {
  position: relative;
  min-width: 0;
  height: 48px;
  height: clamp(44px, 7cqh, 88px);
  background:
    linear-gradient(var(--color-border), var(--color-border)) center / 100% 1px no-repeat,
    repeating-linear-gradient(90deg, var(--color-border-subtle) 0 1px, transparent 1px 12.5%);
}
.audition-wave svg {
  width: 100%;
  height: 100%;
  fill: var(--deck-signal);
}
.audition-wave__played {
  fill: var(--deck-action);
  clip-path: inset(0 calc(100% - var(--played)) 0 0);
}
.audition-wave__head {
  position: absolute;
  inset-block: 0;
  left: var(--played);
  width: 2px;
  background: var(--color-text);
  transform: translateX(-1px);
  box-shadow: 0 0 0 1px var(--color-inset);
}
.audition-wave__head::before {
  content: "";
  display: block;
  width: 8px;
  height: 5px;
  margin-left: -3px;
  background: inherit;
}
.audition-wave input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  margin: 0;
  cursor: ew-resize;
}
.audition-wave:focus-within {
  outline: 2px solid var(--deck-action);
  outline-offset: 3px;
}
</style>
