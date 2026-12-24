<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { openNativeTake, type NativeTakeView } from "../../app/live/nativeTake";
import { nativeTakeText as t } from "../i18n/catalog/nativeTake";

const props = defineProps<{ confirmed: boolean; back?: ((file: File) => Promise<void>) | undefined }>();
const emit = defineEmits<{ importing: [value: boolean] }>();
const picker = (
  window as Window & {
    showDirectoryPicker?: (options: { mode: "read" }) => Promise<FileSystemDirectoryHandle>;
  }
).showDirectoryPicker;
const take = shallowRef<NativeTakeView>();
const trackId = ref("");
const volumes = shallowRef<File[]>([]);
const index = ref(0);
const file = computed(() => volumes.value[index.value]);
const loading = ref(false);
const importing = ref(false);
const message = ref("");
const player = shallowRef<HTMLAudioElement>();
let request: AbortController | undefined;
let previewUrl = "";
const comparing = ref(false);
const part = ref("");
let comparison: AbortController | undefined;

function stop() {
  comparison?.abort();
  comparison = undefined;
  comparing.value = false;
  part.value = "";
  const audio = player.value;
  player.value = undefined;
  if (audio) {
    audio.onerror = audio.onended = audio.ontimeupdate = null;
    audio.pause();
    audio.removeAttribute("src");
  }
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = "";
}
watch(() => props.confirmed, stop, { flush: "sync" });
watch(
  index,
  () => {
    stop();
    message.value = "";
  },
  { flush: "sync" },
);
function reset() {
  stop();
  request?.abort();
  request = undefined;
  loading.value = false;
  message.value = "";
  take.value = undefined;
  trackId.value = "";
  volumes.value = [];
  index.value = 0;
}
onBeforeUnmount(reset);
defineExpose({ reset, stop });

async function read(id?: string) {
  if (importing.value || !picker) return;
  const current = take.value;
  if (!id) reset();
  // 切轨或关闭时丢弃迟到的目录选择及分卷结果，不能沿用前一轨的文件。
  request?.abort();
  stop();
  index.value = 0;
  volumes.value = [];
  trackId.value = id ?? "";
  message.value = "";
  loading.value = true;
  request = new AbortController();
  const { signal } = request;
  let picking = !id;
  try {
    if (id && current) {
      const files = await current.volumes(id, signal);
      if (!files.length) throw Error();
      if (!signal.aborted) volumes.value = files;
    } else {
      const dir = await picker.call(window, { mode: "read" });
      if (signal.aborted) return;
      picking = false;
      const view = await openNativeTake(dir, signal);
      if (!signal.aborted) take.value = view;
    }
  } catch (error) {
    if (signal.aborted) return;
    if (current && id) take.value = { ...current, status: "incomplete" };
    const name = error instanceof Error || error instanceof DOMException ? error.name : "";
    if (picking && name === "AbortError") message.value = t.cancelled;
    else if (picking || name === "NotAllowedError" || name === "SecurityError") message.value = t.denied;
    else message.value = t.invalid;
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}

async function compare() {
  const current = take.value;
  if (
    !current?.compare ||
    current.status !== "complete" ||
    !props.confirmed ||
    loading.value ||
    importing.value ||
    player.value ||
    comparing.value
  )
    return;
  comparison = new AbortController();
  const { signal } = comparison;
  comparing.value = true;
  message.value = "";
  try {
    const clip = await current.compare(signal);
    if (signal.aborted || current !== take.value || !props.confirmed) return;
    preview(clip);
  } catch {
    if (!signal.aborted) {
      stop();
      message.value = t.compareFailed;
    }
  }
}
function preview(clip?: File) {
  const source = clip ?? file.value;
  if (!source || !props.confirmed || importing.value || player.value || (comparing.value && !clip)) return;
  message.value = "";
  function fail() {
    stop();
    message.value = t.failedPreview;
  }
  try {
    previewUrl = URL.createObjectURL(source);
    const audio = new Audio(previewUrl);
    player.value = audio;
    if (clip) {
      part.value = t.before;
      // 对比文件的两段时长相同，中间留半秒静音。用播放器实际进度标记当前一段。
      audio.ontimeupdate = () => {
        if (!Number.isFinite(audio.duration)) return;
        const end = (audio.duration - 0.5) / 2;
        part.value = audio.currentTime < end ? t.before : audio.currentTime < end + 0.5 ? t.gap : t.after;
      };
    }
    audio.onended = stop;
    audio.onerror = fail;
    void audio.play().catch(() => {
      if (player.value === audio) fail();
    });
  } catch {
    fail();
  }
}
function download() {
  if (!file.value || importing.value) return;
  message.value = "";
  try {
    const link = document.createElement("a");
    const url = URL.createObjectURL(file.value);
    // 浏览器异步接管下载，不能在 click 同步返回时撤销 URL。
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    link.href = url;
    link.download = file.value.name;
    link.click();
  } catch {
    message.value = t.failedDownload;
  }
}
async function handoff() {
  if (!file.value || !props.confirmed || !props.back || importing.value) return;
  stop();
  message.value = "";
  importing.value = true;
  emit("importing", true);
  try {
    await props.back(file.value);
  } catch {
    message.value = t.failedImport;
  } finally {
    importing.value = false;
    emit("importing", false);
  }
}
</script>
<template>
  <section class="lv-panel" data-testid="native-take">
    <h2>{{ t.title }}</h2>
    <p v-if="!picker" role="status">{{ t.unsupported }}</p>
    <template v-else>
      <p>{{ t.hint }}</p>
      <div class="lv-line">
        <button data-testid="native-take-open" :disabled="loading || importing" @click="read()">{{ t.open }}</button>
        <button v-if="take || loading" data-testid="native-take-close" :disabled="importing" @click="reset">
          {{ t.close }}
        </button>
      </div>
      <template v-if="take">
        <h3>{{ take.id }}</h3>
        <strong :role="take.status === 'complete' ? 'status' : 'alert'">{{ t[take.status] }}</strong>
        <div v-if="take.status === 'complete' && take.compare" class="lv-line">
          <button v-if="comparing" data-testid="native-compare-stop" @click="stop">{{ t.stop }}</button>
          <button
            v-else
            class="lv-primary"
            data-testid="native-compare"
            :disabled="!confirmed || loading || importing || !!player"
            @click="compare"
          >
            {{ t.compare }}
          </button>
          <span role="status">{{ comparing ? part || t.preparing : t.compareHint }}</span>
        </div>
        <div v-for="track in take.tracks" :key="track.id" class="lv-line">
          <button
            :data-testid="`native-track-${track.id}`"
            :aria-pressed="track.id === trackId"
            :disabled="importing"
            @click="read(track.id)"
          >
            {{ t.tracks[track.id] }} · {{ track.id }}
          </button>
          <span
            >{{ track.sampleRate }} {{ t.rate }} · {{ track.frames }} {{ t.frames }} · {{ t.latency }}
            {{ track.latencyFrames }} {{ t.frames }}</span
          >
        </div>
      </template>
      <p v-if="loading || importing" role="status">{{ importing ? t.importing : t.loading }}</p>
      <p v-if="message" role="alert">{{ message }}</p>
      <div v-if="file" class="lv-line">
        <label
          >{{ t.volume }}
          <select v-model="index" :disabled="importing">
            <option v-for="(volume, i) in volumes" :key="i" :value="i">
              {{ i + 1 }} / {{ volumes.length }} · {{ volume.name }}
            </option>
          </select>
        </label>
        <button v-if="player && !comparing" data-testid="native-take-stop" @click="stop">{{ t.stop }}</button>
        <button
          v-else
          data-testid="native-take-play"
          :disabled="!confirmed || importing || comparing"
          @click="preview()"
        >
          {{ t.play }}
        </button>
        <button data-testid="native-take-download" :disabled="importing" @click="download">{{ t.download }}</button>
        <button data-testid="native-take-studio" :disabled="!confirmed || !back || importing" @click="handoff">
          {{ t.studio }}
        </button>
      </div>
    </template>
  </section>
</template>
