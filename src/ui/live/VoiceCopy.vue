<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { triggerBrowserDownload } from "../../app/download";
import { voiceNames, voicePreset, voiceLatency, type VoiceOptions, type VoicePreset } from "../../core/live/voiceCopy";
import { voiceCopyText as t } from "../i18n/catalog/voiceCopy";

const props = defineProps<{
  rate: number;
  frames: number;
  disabled: boolean;
  visible: boolean;
  muted: boolean;
  render: (p: VoiceOptions, signal: AbortSignal, progress: (n: number) => void) => Promise<File[]>;
  transfer: (file: File) => Promise<void>;
}>();
const options = ref(voicePreset("broadcast"));
const job = shallowRef<AbortController>();
const files = shallowRef<File[]>([]);
const volume = ref(0),
  progress = ref(0),
  failed = ref(false);
const player = ref<HTMLAudioElement>(),
  url = ref("");
const file = computed(() => files.value[volume.value]);
const locked = computed(() => props.disabled || !!job.value);
const delay = computed(() => voiceLatency(options.value, props.rate));
const ranges = {
  semitones: [-12, 12, 0.1],
  formant: [0.75, 1.35, 0.01],
  wet: [0, 100, 1],
  decay: [0.1, 4, 0.1],
  hz: [0, 200, 1],
  depth: [0, 1, 0.01],
} as const;
const fields = computed(() => {
  const keys: (keyof typeof ranges)[] = ["semitones", "formant", "wet"];
  if (["stage", "reverb"].includes(options.value.preset)) keys.push("decay");
  if (["robot", "tape"].includes(options.value.preset)) keys.push("hz", "depth");
  return keys;
});
function release() {
  if (player.value && !player.value.paused) player.value.pause();
  if (url.value) URL.revokeObjectURL(url.value);
  url.value = "";
}
function cancel() {
  job.value?.abort();
  job.value = undefined;
}
function clear() {
  cancel();
  release();
  volume.value = 0;
  files.value = [];
  failed.value = false;
}
watch(options, clear, { deep: true, flush: "sync" });
watch(
  () => props.visible,
  (visible) => {
    if (!visible) clear();
  },
);
watch([file, () => props.muted, () => props.disabled, () => props.visible], () => {
  release();
  if (file.value && props.visible && !props.muted && !props.disabled) url.value = URL.createObjectURL(file.value);
});
onBeforeUnmount(clear);
function select(event: Event) {
  options.value = voicePreset((event.target as HTMLSelectElement).value as VoicePreset);
}
async function runRender() {
  if (locked.value || !props.visible) return;
  clear();
  const control = new AbortController();
  job.value = control;
  progress.value = 0;
  try {
    const output = await props.render({ ...options.value }, control.signal, (n) => {
      if (!control.signal.aborted) progress.value = n;
    });
    if (!output.length) throw Error("INCOMPLETE_SESSION");
    if (!control.signal.aborted) files.value = output;
  } catch {
    if (!control.signal.aborted) failed.value = true;
  } finally {
    if (job.value === control) job.value = undefined;
  }
}
function save() {
  if (file.value) triggerBrowserDownload(file.value, file.value.name);
}
async function edit() {
  if (file.value) {
    if (player.value && !player.value.paused) player.value.pause();
    await props.transfer(file.value);
  }
}
function toggle(e: Event) {
  if (!(e.currentTarget as HTMLDetailsElement).open && player.value && !player.value.paused) player.value.pause();
}
</script>
<template>
  <details class="voice-copy" data-testid="voice-copy" @toggle="toggle">
    <summary>{{ t.title }}</summary>
    <p>{{ t.note }}</p>
    <div class="lv-line">
      <label
        >{{ t.preset }}
        <select data-testid="voice-preset" :disabled="locked" :value="options.preset" @change="select">
          <option v-for="name of voiceNames" :key="name" :value="name">{{ t.names[name] }}</option>
        </select>
      </label>
      <button :disabled="locked" @click="options = voicePreset(options.preset)">{{ t.reset }}</button>
    </div>
    <div class="voice-copy__params">
      <label v-for="key of fields" :key="key">
        <span
          >{{ t[key] }} <b>{{ options[key] }}</b></span
        >
        <input
          v-model.number="options[key]"
          type="range"
          :aria-label="t[key]"
          :data-testid="`voice-${key}`"
          :disabled="locked"
          :min="ranges[key][0]"
          :max="ranges[key][1]"
          :step="ranges[key][2]"
        />
      </label>
    </div>
    <label class="lv-line"><input v-model="options.tail" type="checkbox" :disabled="locked" />{{ t.tail }}</label>
    <p data-testid="voice-delay">
      {{ t.delay }} {{ delay }} {{ t.frames }} · {{ ((delay * 1000) / rate).toFixed(2) }} ms · {{ t.compensation }}
    </p>
    <p v-if="failed" role="alert">{{ t.error }}</p>
    <div class="lv-line">
      <button class="lv-primary" data-testid="voice-render" :disabled="locked" @click="runRender">
        {{ failed ? t.retry : t.render }}
      </button>
      <template v-if="job">
        <progress :aria-label="t.processing" :value="progress" :max="frames" />
        <button data-testid="voice-cancel" @click="cancel">{{ t.cancel }}</button>
      </template>
      <template v-if="file">
        <select v-if="files.length > 1" v-model="volume" :disabled="locked" :aria-label="t.volume">
          <option v-for="(part, i) of files" :key="part.name" :value="i">{{ t.volume }} {{ i + 1 }}</option>
        </select>
        <button :disabled="locked" data-testid="voice-save" @click="save">{{ t.save }}</button>
        <button :disabled="locked" data-testid="voice-studio" @click="edit">{{ t.edit }}</button>
      </template>
    </div>
    <audio v-if="url" ref="player" controls preload="none" :aria-label="t.preview" :src="url" />
  </details>
</template>
<style scoped>
.voice-copy {
  margin-top: 12px;
  border-top: 1px solid var(--edge);
  padding-top: 10px;
}
.voice-copy__params {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 8px 20px;
  margin-top: 12px;
}
.voice-copy__params label {
  display: grid;
}
.voice-copy__params span {
  display: flex;
  justify-content: space-between;
}
.voice-copy__params b {
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.voice-copy audio {
  display: block;
  margin-top: 12px;
  max-width: 100%;
}
</style>
