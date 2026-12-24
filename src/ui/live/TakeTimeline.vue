<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { renderTake } from "../../app/live/replay";
import type { Take } from "../../core/live/segments";
import { dictionary } from "../../core/live/parameters";
import { triggerBrowserDownload } from "../../app/download";
import { liveText as l } from "../i18n/catalog/live";
import { replayVersion } from "../../core/live/replayVersion";
import type { VoiceOptions } from "../../core/live/voiceCopy";
import VoiceCopy from "./VoiceCopy.vue";

const props = defineProps<{
  take: Take;
  muted: boolean;
  dir: FileSystemDirectoryHandle | undefined;
  track: number;
  disabled: boolean;
  visible: boolean;
  run: (fn: () => Promise<unknown>) => Promise<void>;
  transfer: (file: File) => Promise<void>;
}>();
const omit = ref<number[]>([]),
  output = shallowRef<File[]>([]),
  progress = ref(0),
  volume = ref(0);
const job = shallowRef<AbortController>();
const supported = computed(() => !!replayVersion(props.take));
const changes = computed(() =>
  props.take.events.map((event, index) => ({ event, index })).filter(({ event }) => event.kind === "patch"),
);
const page = ref(0),
  size = 10;
const labels: Record<string, string> = { record: l.record, pause: l.recPause, stop: l.end, emergency: l.panic };
const markers = computed(() => props.take.events.filter((e) => e.kind !== "patch"));
function toggle(index: number) {
  omit.value = omit.value.includes(index) ? omit.value.filter((i) => i !== index) : [...omit.value, index];
  output.value = [];
}
function cancel() {
  job.value?.abort();
}
onBeforeUnmount(cancel);
watch(
  () => [props.track, props.visible, props.take, props.dir],
  () => {
    cancel();
    output.value = [];
    omit.value = [];
    page.value = 0;
  },
);
async function render() {
  const controller = new AbortController();
  job.value = controller;
  progress.value = 0;
  output.value = [];
  volume.value = 0;
  try {
    const files = await renderTake({
      take: props.take,
      dir: props.dir,
      tap: props.track,
      omit: [...omit.value],
      signal: controller.signal,
      progress: (n) => {
        progress.value = n;
      },
    });
    if (!controller.signal.aborted) output.value = files;
  } catch (e) {
    if (!controller.signal.aborted) throw e;
  } finally {
    job.value = undefined;
  }
}
async function sendRendered() {
  const file = output.value[volume.value];
  if (file) await props.transfer(file);
}
function save() {
  const file = output.value[volume.value];
  if (file) triggerBrowserDownload(file, file.name);
}
function copyVoice(voice: VoiceOptions, signal: AbortSignal, onProgress: (frames: number) => void) {
  return renderTake({ take: props.take, dir: props.dir, tap: 0, omit: [], voice, signal, progress: onProgress });
}
</script>
<template>
  <section class="lv-timeline">
    <p>{{ l.rawNotice }}</p>
    <p v-for="gap in take.gaps" :key="gap.frame">{{ l.brokenSpan }} · {{ gap.frame }} + {{ gap.n }} {{ l.frame }}</p>
    <p v-if="!supported">{{ l.readOnly }}</p>
    <details v-else data-testid="timeline">
      <summary>{{ l.automation }} · {{ changes.length }}</summary>
      <p>{{ l.timelineHelp }}</p>
      <ol class="lv-timeline__marks">
        <li v-for="(item, i) in markers" :key="i">
          {{ item.kind === "emergency" && !item.muted ? l.restore : labels[item.kind] }} · {{ item.frame }}
          {{ l.frame }}
        </li>
      </ol>
      <label
        v-for="{ event, index } in changes.slice(page * size, (page + 1) * size)"
        :key="index"
        class="lv-timeline__row"
      >
        <input type="checkbox" :checked="!omit.includes(index)" :disabled="disabled" @change="toggle(index)" />
        {{ event.frame }} {{ l.frame }} · {{ l.channels[event.channel] }}
        <span v-for="(value, key) in event.values" :key="key"
          >{{ dictionary.get(key)?.name }} {{ value }} {{ dictionary.get(key)?.unit }}</span
        >
      </label>
      <div v-if="changes.length > size" class="lv-line">
        <button :disabled="page === 0" @click="page--">{{ l.previous }}</button>
        <span>{{ page + 1 }} / {{ Math.ceil(changes.length / size) }}</span>
        <button :disabled="(page + 1) * size >= changes.length" @click="page++">{{ l.next }}</button>
      </div>
      <div class="lv-line">
        <button data-testid="live-render" :disabled="disabled || track < 4" @click="run(render)">{{ l.render }}</button>
        <template v-if="job">
          <progress :aria-label="l.render" :max="Number(take.frames)" :value="progress" />
          <button @click="cancel">{{ l.cancel }}</button>
        </template>
        <template v-if="output.length">
          <select v-if="output.length > 1" v-model="volume" :disabled="disabled" :aria-label="l.selectVolume">
            <option v-for="(file, i) in output" :key="file.name" :value="i">{{ l.volume }} {{ i + 1 }}</option>
          </select>
          <button data-testid="live-render-download" :disabled="disabled" @click="save">{{ l.rendered }}</button>
          <button :disabled="disabled" @click="sendRendered">{{ l.editRendered }}</button>
        </template>
      </div>
    </details>
    <VoiceCopy
      v-if="supported && take.mask & 1"
      :key="take.id"
      :muted="muted"
      :rate="take.rate"
      :frames="Number(take.frames)"
      :visible="visible"
      :disabled="disabled"
      :render="copyVoice"
      :transfer="transfer"
    />
  </section>
</template>
<style scoped>
.lv-timeline__marks {
  max-height: 7rem;
  overflow: auto;
  font-variant-numeric: tabular-nums;
}
.lv-timeline__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  cursor: pointer;
}
.lv-timeline__row input {
  width: 20px;
  height: 20px;
}
</style>
