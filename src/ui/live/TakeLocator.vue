<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { LiveSession } from "../../app/live/session";
import { shortDeviceId } from "../../core/live/diagnosticsAdapters";
import { TRACK_NAMES } from "../../core/live/mix";
import { locateTake, readTakeClip, type TakeLocation } from "../../core/live/takeLocate";
import { takeLocateText as t } from "../i18n/catalog/takeLocate";
import { liveText } from "../i18n/catalog/live";

const props = defineProps<{ session: LiveSession; visible: boolean; track: number; disabled: boolean }>();
const panel = ref<HTMLElement>();
const location = shallowRef<TakeLocation>();
const message = ref("");
const loading = ref(false);
const ready = shallowRef<{ buffer: AudioBuffer; ctx: AudioContext; id: string; label: string }>();
const playing = shallowRef<AudioBufferSourceNode>();
let job: AbortController | undefined;
let lastFrame: string | undefined;

function cancel() {
  job?.abort();
  job = undefined;
  loading.value = false;
  ready.value = undefined;
  const node = playing.value;
  playing.value = undefined;
  if (node) {
    node.onended = null;
    node.disconnect();
    node.stop();
  }
}
function locate(frame: string) {
  cancel();
  lastFrame = frame;
  const s = props.session;
  const result = locateTake(
    { saved: s.saved, recentTakeId: s.recentTakeId, epoch: s.getSnapshot().epoch, rate: s.rate },
    props.track,
    frame,
  );
  location.value = undefined;
  message.value = "";
  if (!s.graph) message.value = t.epoch;
  else if (result.error) message.value = t[result.error];
  else location.value = result;
  void nextTick(() => panel.value?.scrollIntoView?.({ block: "nearest" }));
}
defineExpose({ locate });

function blocked() {
  const s = props.session;
  if (s.emergency) return t.muted;
  if (!props.visible || props.disabled || s.listening !== -1 || s.recording !== "off") return t.busy;
  return "";
}
function valid(ctx: AudioContext, id: string, pos: TakeLocation) {
  const s = props.session;
  return (
    !blocked() &&
    !document.hidden &&
    panel.value?.closest("details")?.open !== false &&
    s.state === "running" &&
    s.graph?.context === ctx &&
    ctx.state === "running" &&
    !!id &&
    id !== "default" &&
    id !== "communications" &&
    id === s.output &&
    (ctx as AudioContext & { sinkId?: unknown }).sinkId === id &&
    pos === location.value &&
    pos.take === s.saved &&
    pos.take.id === s.recentTakeId &&
    pos.track.tap === props.track &&
    pos.take.epoch === s.getSnapshot().epoch &&
    pos.take.rate === ctx.sampleRate
  );
}
function changed() {
  cancel();
  message.value = blocked() || t.changed;
}
function guard(ctx: AudioContext, signal: AbortSignal) {
  const options = { signal };
  ctx.addEventListener("sinkchange", changed, options);
  ctx.addEventListener("statechange", changed, options);
  navigator.mediaDevices?.addEventListener("devicechange", changed, options);
  document.addEventListener("visibilitychange", changed, options);
  window.addEventListener("pagehide", changed, options);
  panel.value?.closest("details")?.addEventListener(
    "toggle",
    () => {
      if (!panel.value?.closest("details")?.open) cancel();
    },
    options,
  );
}

async function prepare() {
  cancel();
  const pos = location.value;
  const s = props.session;
  const ctx = s.graph?.context;
  const id = s.output;
  if (!pos || !ctx || !valid(ctx, id, pos)) {
    message.value = blocked() || t.device;
    return;
  }
  job = new AbortController();
  const { signal } = job;
  loading.value = true;
  message.value = "";
  let reading = false;
  try {
    guard(ctx, signal);
    const device = (await s.listDevices()).find((d) => d.kind === "audiooutput" && d.id === id);
    if (signal.aborted) return;
    if (!device?.label || device.label === liveText.deviceHidden || !valid(ctx, id, pos)) throw Error("DEVICE_LOST");
    reading = true;
    // 不调用会隐式创建目录的 storage()，OPFS 与用户选定目录均只读。
    const parent = s.dir ?? (await navigator.storage.getDirectory());
    const root = await parent.getDirectoryHandle("AudioLens-Live");
    const folder = await root.getDirectoryHandle(pos.take.id);
    const pcm = await readTakeClip(
      pos,
      async (...path) => {
        const name = path.pop()!;
        let dir = folder;
        for (const part of path) dir = await dir.getDirectoryHandle(part);
        return (await dir.getFileHandle(name)).getFile();
      },
      signal,
    );
    reading = false;
    if (signal.aborted) return;
    if (!valid(ctx, id, pos)) throw Error("DEVICE_LOST");
    const buffer = ctx.createBuffer(2, pos.count, pos.take.rate);
    // 两声道共用衰减，峰值至多 -20 dBFS，首尾 5 ms 淡入淡出，仅处理试听副本。
    let peak = 1;
    for (const channel of pcm) for (const sample of channel) peak = Math.max(peak, Math.abs(sample));
    const fade = pos.take.rate * 0.005;
    for (const [index, channel] of pcm.entries()) {
      const out = buffer.getChannelData(index);
      for (let i = 0; i < out.length; i++)
        out[i] = channel[i]! * (0.1 / peak) * Math.min(1, i / fade, (out.length - 1 - i) / fade);
    }
    ready.value = { buffer, ctx, id, label: `${device.label} ${shortDeviceId(id)}` };
  } catch (e) {
    if (signal.aborted) return;
    cancel();
    message.value = !reading
      ? t.device
      : e instanceof DOMException && e.name === "NotAllowedError"
        ? t.denied
        : t.damaged;
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}
function play() {
  const clip = ready.value;
  const pos = location.value;
  if (!clip || !pos || !valid(clip.ctx, clip.id, pos)) return changed();
  const { ctx, buffer } = clip;
  ready.value = undefined;
  try {
    // 只接入已核实的当前监听端点，不创建新上下文，不进入混音图。
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.onended = () => {
      node.disconnect();
      if (node === playing.value) {
        playing.value = undefined;
        cancel();
      }
    };
    node.connect(ctx.destination);
    try {
      node.start();
      playing.value = node;
    } catch {
      node.disconnect();
      changed();
    }
  } catch {
    changed();
  }
}
watch(
  [
    () => props.session,
    () => props.session.saved,
    () => props.session.graph,
    () => props.session.recentTakeId,
    () => props.session.dir,
    () => props.session.getSnapshot().epoch,
  ],
  () => {
    cancel();
    if (lastFrame !== undefined) message.value = t.project;
    lastFrame = undefined;
    location.value = undefined;
  },
  { flush: "sync" },
);
watch(
  () => props.track,
  () => {
    if (lastFrame !== undefined) locate(lastFrame);
  },
);
watch(
  () => [
    props.visible,
    props.disabled,
    props.session.emergency,
    props.session.output,
    props.session.listening,
    props.session.state,
    props.session.recording,
  ],
  () => {
    if (job) changed();
    else if (location.value) message.value = "";
  },
  { flush: "sync" },
);
onBeforeUnmount(cancel);
</script>

<template>
  <section ref="panel" class="take-locator" :aria-label="t.title">
    <div aria-live="polite">
      <template v-if="location">
        <h3>{{ t.title }} · {{ TRACK_NAMES[track] }}</h3>
        <p>
          {{ t.graph }} {{ location.frame }} · {{ t.epochLabel }} {{ location.take.epoch }} · {{ t.delayLabel }}
          {{ location.track.latencyFrames }}
        </p>
        <p>
          {{ t.position }} {{ location.position }} ({{ (location.position / location.take.rate).toFixed(3) }}
          {{ t.seconds }}) · {{ t.segment }} {{ location.segment }} · {{ t.offset }} {{ location.offset }}
        </p>
        <p>
          {{ t.clip }} {{ (location.count / location.take.rate).toFixed(3) }} {{ t.seconds }} · {{ t.marker }}
          {{ ((location.position - location.from) / location.take.rate).toFixed(3) }} {{ t.seconds }}
        </p>
      </template>
      <p v-if="location && blocked()">{{ blocked() }}</p>
      <p v-else-if="message">{{ message }}</p>
      <p v-if="loading">{{ t.loading }}</p>
    </div>
    <div v-if="location" class="lv-line">
      <button v-if="playing" type="button" @click="cancel">{{ t.stop }}</button>
      <template v-else-if="ready || loading">
        <template v-if="ready">
          <p>{{ t.hint }}</p>
          <button type="button" :disabled="!!blocked()" @click="play">{{ t.confirm }} · {{ ready.label }}</button>
        </template>
        <button type="button" @click="cancel">{{ t.cancel }}</button>
      </template>
      <button v-else type="button" :disabled="!!blocked()" @click="prepare">{{ t.prepare }}</button>
    </div>
  </section>
</template>

<style scoped>
.take-locator {
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.take-locator button {
  min-height: 44px;
  max-width: 100%;
  white-space: normal;
}
</style>
