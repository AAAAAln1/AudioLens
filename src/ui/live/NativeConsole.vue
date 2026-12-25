<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import NativeAdvanced, { deviceName, level, useNativeMeters } from "./NativeAdvanced.vue";
import NativeAssistant from "./NativeAssistant.vue";
import NativeRecording from "./NativeRecording.vue";
import NativeMedia from "./NativeMedia.vue";
import NativeApo from "./NativeApo.vue";
import { mediaText as m } from "../i18n/catalog/nativeMedia";
import NativePresets from "./NativePresets.vue";
import NativeTakePanel from "./NativeTakePanel.vue";
import { nativeTakeText as t } from "../i18n/catalog/nativeTake";
import { nativeClient } from "../../app/live/nativeClient";
import { quickAvailable } from "../../app/live/nativeQuick";
import { showcaseAvailable } from "../../app/live/showcase";
import { sourceInventory, type NativeRoute } from "../../app/live/nativeSources";
import { prepareAudition, type Audition, type AuditionMode } from "../../app/live/systemEqualizer";
import SystemSources from "./SystemSources.vue";
import ComputerPlayback from "./ComputerPlayback.vue";
import SystemStatus from "./SystemStatus.vue";
import SystemEqualizer from "./SystemEqualizer.vue";
import { equalizerGesture } from "../../app/live/equalizerGesture";
import { inspectPlayback, readPlayback } from "../../app/live/computerPlayback";
import { writable } from "../../app/live/nativeProtocol";
import { errors } from "../../core/live/protocol";
import { nativeText as n } from "../i18n/catalog/native";
import { computerText as computer } from "../i18n/catalog/computerPlayback";
import { liveText as l } from "../i18n/catalog/live";
import LiveStage from "./LiveStage.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import ParameterRack from "./ParameterRack.vue";
import "./live.css";

defineProps<{ handoff?: (file: File) => Promise<void> }>();
const emit = defineEmits<{ web: []; back: [] }>();
const gui = quickAvailable();
const showcase = showcaseAvailable();
const { sources, loading, sourceError, loadSources, cancelSources } = sourceInventory();
const native = ref(gui),
  root = ref<HTMLElement>();
const client = nativeClient();
// 桌面本机快速调音：工作台五栏构图（日出横幅 + 预设栏 + 主调音 + 助手栏）。
const RAIL = { key: "audiolens.live.railW", min: 176, max: 300, def: 220 };
const AGENT = { key: "audiolens.live.agentW", min: 292, max: 520, def: 344 };
function initialWidth(key: string, min: number, max: number, fallback: number) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
  } catch {
    return fallback;
  }
}
const railW = ref(initialWidth(RAIL.key, RAIL.min, RAIL.max, RAIL.def));
const agentW = ref(initialWidth(AGENT.key, AGENT.min, AGENT.max, AGENT.def));
type DeskDrag = { kind: "rail" | "agent"; startX: number; startW: number };
let deskDrag: DeskDrag | undefined;
function saveDesk() {
  try {
    localStorage.setItem(RAIL.key, String(railW.value));
    localStorage.setItem(AGENT.key, String(agentW.value));
  } catch {
    // 本地布局偏好写不进去时不影响本次使用。
  }
}
function setDeskWidth(kind: "rail" | "agent", value: number) {
  if (kind === "rail") railW.value = Math.min(RAIL.max, Math.max(RAIL.min, Math.round(value)));
  else agentW.value = Math.min(AGENT.max, Math.max(AGENT.min, Math.round(value)));
}
function moveDeskDrag(event: PointerEvent) {
  if (!deskDrag) return;
  const delta = event.clientX - deskDrag.startX;
  setDeskWidth(deskDrag.kind, deskDrag.kind === "rail" ? deskDrag.startW + delta : deskDrag.startW - delta);
}
function endDeskDrag() {
  if (!deskDrag) return;
  deskDrag = undefined;
  window.removeEventListener("pointermove", moveDeskDrag);
  window.removeEventListener("pointerup", endDeskDrag);
  window.removeEventListener("pointercancel", endDeskDrag);
  document.documentElement.classList.remove("lv-resizing");
  saveDesk();
}
function beginDeskDrag(kind: "rail" | "agent", event: PointerEvent) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  event.preventDefault();
  endDeskDrag();
  deskDrag = { kind, startX: event.clientX, startW: kind === "rail" ? railW.value : agentW.value };
  document.documentElement.classList.add("lv-resizing");
  window.addEventListener("pointermove", moveDeskDrag);
  window.addEventListener("pointerup", endDeskDrag);
  window.addEventListener("pointercancel", endDeskDrag);
}
function resetDesk() {
  railW.value = RAIL.def;
  agentW.value = AGENT.def;
  saveDesk();
}
function nudgeDesk(kind: "rail" | "agent", event: KeyboardEvent) {
  if (event.key === "Home") {
    event.preventDefault();
    resetDesk();
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  event.stopPropagation();
  const step = (event.shiftKey ? 32 : 12) * (event.key === "ArrowRight" ? 1 : -1);
  setDeskWidth(kind, (kind === "rail" ? railW.value : agentW.value) + (kind === "rail" ? step : -step));
  saveDesk();
}
const { status, challenge, connected, pending, muting, error, devices, caps, snapshot: s } = client;
const desk = computed(() => gui && !!s.value && s.value.mode === "loopback");
const agentHidden = ref(false);
const agentSession = ref(0);
async function showAssistant(visible: boolean) {
  agentHidden.value = !visible;
  await nextTick();
  const selector = visible ? "#live-agent-input" : "[aria-controls='stage-agent']";
  root.value?.querySelector<HTMLElement>(selector)?.focus();
}
const { lastReceipt, appliedFrame, editable, authorize, stop, stopping, refresh, edit, emergency, close } = client;
const { media, mediaPending, mediaError, record, recordPending, recordError } = client;
const { clearing, apoError, clearApoMute } = client;
const gesture = equalizerGesture({ snapshot: s, lastReceipt, pending, caps, stopping, muting, edit });
const assistantPort = { snapshot: s, lastReceipt, pending, caps, stopping, muting, edit };
const panel = ref<InstanceType<typeof NativeTakePanel>>();
// 首屏主行动直接把焦点落到第一个可拖的推子上；屏幕阅读器与键盘用户也能立刻开始。
function startTuning(event?: Event) {
  event?.preventDefault();
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const slider = root.value?.querySelector<HTMLElement>('[data-testid="system-eq-bass"]');
  const stage = root.value?.querySelector<HTMLElement>("#stage-tuning");
  (slider ?? stage)?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  slider?.focus({ preventScroll: true });
}
const confirmed = ref(false);
const importing = ref(false);
const monitorSeen = ref(false);
const mediaSeen = ref(false);
const offline = computed(
  () =>
    (status.value === "idle" || status.value === "expired") &&
    !connected.value &&
    !s.value &&
    !recordPending.value &&
    !muting.value,
);
const recording = computed(
  () => !!recordPending.value || (!!s.value && !["off", "recoverable"].includes(s.value.recording)),
);
const locked = computed(() => {
  // 展示模式没有真实会话，不锁定返回与界面按钮。
  if (showcase) return false;
  return (
    importing.value ||
    recording.value ||
    !!mediaPending.value ||
    (gui ? !offline.value : (monitorSeen.value || mediaSeen.value) && !confirmed.value)
  );
});
// 断开控制不会停止宿主。文件选择器尚未返回时同样保护工作室交接。
watch(
  mediaPending,
  (action, previous) => {
    if (action?.operation === "loadMedia") mediaSeen.value = true;
    if (
      previous?.operation === "loadMedia" &&
      s.value?.playback?.state === "empty" &&
      mediaError.value &&
      mediaError.value !== "UNCONFIRMED"
    )
      mediaSeen.value = false;
  },
  { flush: "sync" },
);
watch(
  recording,
  (busy) => {
    if (busy) monitorSeen.value = true;
  },
  { flush: "sync" },
);
watch(
  offline,
  () => {
    panel.value?.reset?.();
    confirmed.value = false;
  },
  { flush: "sync" },
);
const audition = shallowRef<Audition>();
const stopBlocked = ref(false);
const managed = computed(
  () => s.value?.mode === "loopback" && s.value.takeover === true && s.value.state === "running",
);
const stopLabel = computed(() => {
  if (stopping.value) return n.quick.stopping;
  if (!managed.value) return n.quick.stop;
  return s.value?.emergency ? computer.stopMuted : computer.return;
});
const verifyReturn = ref(false);
const savedTake = ref("");
function disconnect() {
  cancelSources();
  audition.value = undefined;
  panel.value?.reset?.();
  confirmed.value = false;
  close();
}
async function start(route?: NativeRoute) {
  if (importing.value || loading.value || !offline.value) return;
  panel.value?.reset?.();
  if (route && (route.kind !== "loopback" || !route.outputId || route.inputId !== audition.value?.inputId))
    audition.value = undefined;
  await authorize(route);
  if (route?.kind === "loopback" && route.takeover && status.value !== "waiting") {
    verifyReturn.value = !managed.value && !!error.value && error.value !== "PERMISSION_DENIED";
    if (managed.value || verifyReturn.value) await loadSources();
  }
}
async function stopAudio(mode?: AuditionMode) {
  const saved = mode && s.value && prepareAudition(s.value, mode);
  if (mode && (!saved || !editable.value || muting.value || recording.value)) return;
  const current = s.value;
  const automatic = managed.value;
  if (automatic && (muting.value || (current?.emergency && !window.confirm(computer.releaseMute)))) return;
  // 手动接线只检查 Windows 读回。自动接管必须先向原会话发停止请求，才能触发条件归还。
  if (!automatic && current?.mode === "loopback") {
    const plan = readPlayback();
    if (plan) {
      if (loading.value) return;
      await loadSources();
      if (s.value?.sessionId !== current.sessionId || s.value?.epoch !== current.epoch) return;
      if (!inspectPlayback(sources.value, plan).restored) {
        stopBlocked.value = true;
        return;
      }
    }
  }
  stopBlocked.value = false;
  const take =
    s.value?.recording === "off" && !s.value?.recordingInfo?.failure ? s.value?.recordingInfo?.id : undefined;
  if (!(await stop())) {
    if (automatic) verifyReturn.value = true;
    return;
  }
  if (automatic) verifyReturn.value = false;
  savedTake.value = mode ? "" : (take ?? "");
  audition.value = saved;
  monitorSeen.value = mediaSeen.value = false;
  confirmed.value = true;
  root.value?.focus();
  await loadSources();
}
const lost = computed(() => !!s.value && !["running", "ready"].includes(s.value.state));
function leave() {
  if (locked.value) return;
  panel.value?.reset?.();
  emit("back");
}
const { diagnostics, levels } = useNativeMeters(s);
watch(
  s,
  (snapshot, previous) => {
    if (!snapshot || snapshot.mode !== "loopback") stopBlocked.value = false;
    if (previous?.takeover && snapshot?.state !== "running") verifyReturn.value = true;
    if (!snapshot) return;
    if (previous && snapshot.outputId !== previous.outputId) void loadSources();
    if (snapshot.mode === "monitor" || snapshot.mode === "loopback") monitorSeen.value = true;
    if (snapshot.mode === "playback") mediaSeen.value = true;
    if (snapshot.playback?.state === "empty" && previous?.playback?.version !== snapshot.playback.version)
      mediaSeen.value = false;
  },
  { flush: "sync", immediate: true },
);
const activeOutput = computed(() => {
  const id = s.value?.outputId;
  if (!id) return n.unknown;
  return deviceName(
    id,
    sources.value.find((d) => d.id === id)?.label ||
      devices.value.find((d) => d.kind === "audiooutput" && d.id === id)?.label,
  );
});
// 这些参数已经在主舞台的五个推子里出现，进阶关卡不再重复一遍。
const quick = computed(() =>
  ["speech", "bass", "treble", "width", "auto", "bypass"].filter(
    (id) => Object.hasOwn(s.value?.params ?? {}, id) && writable(caps.value[id]),
  ),
);
const message = computed(() => {
  const code = error.value || (offline.value && sourceError.value);
  if (gui && code === "PERMISSION_DENIED" && offline.value) return n.quick.denied;
  if (gui && code && code !== "NETWORK" && code !== "UNCONFIRMED") return errors[code];
  return !code ? "" : code === "NETWORK" || code === "UNCONFIRMED" ? n[code] : `${code} · ${errors[code]}`;
});
function setupPlayback() {
  const card = root.value?.querySelector<HTMLElement>(".computer");
  if (!card) return;
  const steps = card.querySelector<HTMLDetailsElement>(".computer__install details");
  if (steps) steps.open = true;
  card.scrollIntoView?.({ block: "start" });
  const target = steps?.querySelector("summary") ?? card.querySelector<HTMLElement>("select:enabled, a");
  (target ?? card.querySelector<HTMLButtonElement>("button:enabled"))?.focus({ preventScroll: true });
}
function choose(value: boolean) {
  if (locked.value) return;
  monitorSeen.value = false;
  mediaSeen.value = false;
  disconnect();
  native.value = value;
  root.value?.focus();
}
onMounted(() => {
  root.value?.focus();
  if (gui) void loadSources();
  window.addEventListener("pagehide", disconnect);
});
onBeforeUnmount(() => {
  endDeskDrag();
  cancelSources();
  window.removeEventListener("pagehide", disconnect);
  close();
});
</script>
<template>
  <main ref="root" class="lv" :class="{ 'lv--desk': desk }" tabindex="-1" data-testid="native-console" @keydown.stop>
    <div
      class="lv-body"
      :class="{ 'lv-body--live': !!s, 'lv-body--desk': desk, 'lv-body--collapsed': desk && agentHidden }"
      :style="{ '--rail-w': railW + 'px', '--agent-w': agentW + 'px' }"
    >
      <LiveStage
        :locked="locked"
        :level="levels?.[0][2] ?? 0"
        :title="gui ? n.quick.title : native ? n.native : n.choose"
        @back="leave"
      >
        <template #nav>
          <nav v-if="s" class="lv-topnav" aria-label="舞台导航">
            <a href="#stage-tuning" class="is-on"><b>01</b>主舞台</a>
            <a href="#stage-pro"><b>02</b>进阶</a>
            <a v-if="s.mode === 'loopback'" href="#stage-agent"><b>03</b>助手</a>
            <a href="#stage-rec"><b>04</b>录音</a>
          </nav>
          <button v-if="desk && agentHidden" aria-controls="stage-agent" @click="showAssistant(true)">
            <PixelIcon name="headphones" />调音助手
          </button>
          <span v-if="!gui" class="lv-platform">Windows</span>
          <button v-if="!gui && native" :disabled="locked" @click="choose(false)">{{ n.switch }}</button>
          <button v-if="gui && status === 'authorized' && (!s || lost)" @click="disconnect">{{ n.disconnect }}</button>
          <button
            v-else-if="gui && s"
            data-testid="system-stop"
            :disabled="recording || !!mediaPending || stopping"
            @click="stopAudio()"
          >
            <PixelIcon name="pause" />{{ stopLabel }}
          </button>
          <strong v-if="s && s.recording !== 'off'" role="status">{{ n.record.states[s.recording] }}</strong>
          <button
            v-if="status === 'authorized'"
            class="lv-danger"
            data-testid="native-emergency"
            :disabled="muting || !!s?.emergency"
            :aria-pressed="!!s?.emergency"
            @click="
              panel?.stop();
              emergency();
            "
          >
            <PixelIcon name="mute" />{{ s?.emergency ? n.muted : muting ? n.muting : l.panic }}
          </button>
        </template>
        <p v-if="showcase" class="lv-note" role="status" data-testid="native-showcase-note">
          本机版界面预览：当前为演示数据，无法接管系统声音；完整体验请在 Windows 本机运行 AudioLens.exe。
        </p>
        <p v-if="!s">{{ gui ? "用原来的耳机调电脑声音，或直接试听样片。" : native ? n.scope : n.choice }}</p>
        <template v-else>
          <p class="lv-hero__promise">戴上原来的耳机，边听边调，随时切回原声。</p>
          <div class="lv-launch lv-launch--ready">
            <a class="lv-key lv-key--play" href="#stage-tuning" @click="startTuning"><PixelIcon name="play" />调一下试试</a>
          </div>
        </template>
        <div v-if="gui && offline" class="lv-launch">
          <button
            class="lv-key lv-key--play"
            data-testid="computer-setup"
            :disabled="locked || loading"
            @click="setupPlayback"
          >
            <PixelIcon name="headphones" />设置电脑调音
          </button>
          <button class="lv-key" data-testid="mode-web" :disabled="locked" @click="$emit('web')">
            <PixelIcon name="play" />去网页试听
          </button>
        </div>
      </LiveStage>
      <template v-if="desk">
        <div
          class="lv-split lv-split--rail"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整预设栏宽度"
          :aria-valuenow="railW"
          aria-valuemin="176"
          aria-valuemax="300"
          tabindex="0"
          title="拖动调整预设栏宽度，双击复位"
          @pointerdown="beginDeskDrag('rail', $event)"
          @dblclick="resetDesk"
          @keydown="nudgeDesk('rail', $event)"
        >
          <i aria-hidden="true" />
        </div>
        <div
          v-if="!agentHidden"
          class="lv-split lv-split--agent"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整调音助手宽度"
          :aria-valuenow="agentW"
          aria-valuemin="292"
          aria-valuemax="520"
          tabindex="0"
          title="拖动调整调音助手宽度，双击复位"
          @pointerdown="beginDeskDrag('agent', $event)"
          @dblclick="resetDesk"
          @keydown="nudgeDesk('agent', $event)"
        >
          <i aria-hidden="true" />
        </div>
      </template>
      <section v-if="!native" class="lv-modes">
        <button data-testid="mode-web" @click="$emit('web')">
          <PixelIcon name="tab" />{{ n.web }}<small>{{ n.webHint }}</small>
        </button>
        <button data-testid="mode-native" @click="choose(true)">
          <PixelIcon name="headphones" />{{ n.native }}<small>{{ n.nativeHint }}</small>
        </button>
      </section>
      <template v-else>
        <template v-if="gui">
          <p v-if="verifyReturn" class="lv-note" role="alert" data-testid="computer-recovery">
            {{ computer.recovery }} <a href="ms-settings:sound">{{ computer.settings }}</a>
          </p>
          <div class="native-inputs" :class="{ 'native-inputs--split': offline }">
            <div v-if="!s || s.mode === 'loopback'" v-show="offline || !!s" class="native-inputs__computer">
              <ComputerPlayback
                :devices="sources"
                :busy="loading || importing || recording || stopping || muting || (!offline && !s)"
                :active="!!s"
                :takeover="managed"
                :muted="!!s?.emergency"
                :refresh="loadSources"
                :auto-start="gui"
                @start="start"
                @stop="stopAudio()"
              />
            </div>
            <SystemSources
              v-if="status !== 'authorized'"
              :audition="audition"
              :devices="sources"
              :busy="status === 'waiting' || importing"
              :loading="loading"
              @refresh="loadSources"
              @start="start"
            />
          </div>
          <div v-if="status === 'waiting'" class="lv-line" role="status">
            <span>{{ n.quick.waiting }}</span
            ><button @click="close()">{{ n.cancel }}</button>
          </div>
          <p v-if="status === 'expired'" class="lv-note" role="alert">{{ n.quick.expired }}</p>
          <p v-if="status === 'authorized' && !s" role="status">{{ n.quick.starting }}</p>
          <p v-if="message" role="alert" class="lv-note">{{ message }}</p>
          <p v-if="stopBlocked" role="alert" class="lv-note">{{ n.quick.restoreFirst }}</p>
          <p v-if="lost" role="alert" class="lv-note">{{ n.quick.failed }}</p>
          <p v-else-if="s?.emergency" class="lv-note" role="status">{{ n.quick.muted }}</p>
          <p v-if="recording" role="status">{{ n.quick.stopRecord }}</p>
          <SystemStatus
            v-if="s?.inputId"
            :snapshot="s"
            :sources="sources"
            :levels="levels"
            :busy="!editable || muting || recording"
            @audition="stopAudio"
          />
          <p v-if="s && !s.playback && !s.outputSuppressed" class="lv-sr" data-testid="native-active-output">
            {{ n.activeOutput }} · {{ activeOutput }}
          </p>
          <p v-else-if="s?.playback">{{ n.quick.file }}</p>
          <details
            v-if="offline"
            class="lv-panel"
            :open="!!savedTake"
            @toggle="!($event.target as HTMLDetailsElement).open && panel?.stop()"
          >
            <summary>{{ n.quick.take }}</summary>
            <p v-if="savedTake">{{ t.last }} {{ savedTake }}</p>
            <label
              ><input v-model="confirmed" type="checkbox" :disabled="importing" data-testid="native-take-confirm" />{{
                t.confirm
              }}</label
            >
            <NativeTakePanel ref="panel" :confirmed="confirmed" :back="handoff" @importing="importing = $event" />
          </details>
        </template>
        <section v-else class="lv-panel">
          <div class="lv-line">
            <h2 role="status">{{ n.status[status] }}</h2>
            <template v-if="status === 'authorized'">
              <span>{{ connected ? n.connected : n.reconnecting }}</span>
              <button @click="refresh(true)">{{ n.refresh }}</button
              ><button :disabled="recording || !!mediaPending" @click="disconnect">{{ n.disconnect }}</button>
            </template>
            <template v-else-if="status === 'waiting'">
              <output class="native__code" data-testid="native-challenge">{{ challenge }}</output>
              <span>{{ n.approve }}</span
              ><button @click="close()">{{ n.cancel }}</button>
            </template>
            <button v-else class="lv-primary" data-testid="native-authorize" :disabled="importing" @click="authorize()">
              {{ n.authorize }}
            </button>
          </div>
          <p>{{ t.warning }}</p>
          <p v-if="!offline">{{ s?.playback ? m.scope : t.disconnect }}</p>
          <label v-else
            ><input v-model="confirmed" type="checkbox" :disabled="importing" data-testid="native-take-confirm" />{{
              t.confirm
            }}</label
          >
          <p v-if="message" class="lv-note" role="alert">{{ message }}</p>
          <p v-if="pending" role="status" class="lv-note">{{ n.pending }}</p>
          <details v-if="s" :key="String(!!s.playback)" :open="!s.playback">
            <summary>{{ m.graph }} · {{ n.states[s.state] }} · {{ s.rate }} Hz</summary>
            <h3>
              {{ s.channelId }} · {{ n.states[s.state] }} · {{ n.version }} {{ s.epoch }} / {{ s.revision }} ·
              {{ n.sequence }} {{ s.sequence }}
            </h3>
            <p>
              {{ s.rate }} Hz · {{ n.period }} {{ s.periodFrames }} {{ n.frames }} · {{ n.buffer }}
              {{ s.bufferFrames }} {{ n.frames }} · {{ n.callbacks }} {{ s.callbacks }}
            </p>
            <div class="lv-line">
              <output>{{ n.frame }} {{ s.frame }}</output
              ><output v-if="appliedFrame">{{ n.applied }} {{ appliedFrame }}</output>
            </div>
          </details>
        </section>
        <NativeTakePanel
          v-if="offline && !gui"
          ref="panel"
          :confirmed="confirmed"
          :back="handoff"
          @importing="importing = $event"
        />
        <template v-if="s">
          <NativeApo
            v-if="s.mode === 'apo'"
            :snapshot="s"
            :receipt="lastReceipt"
            :pending="!!pending"
            :disabled="!editable"
            :muting="muting"
            :clearing="clearing"
            :error="apoError"
            :output="activeOutput"
            @edit="edit"
            @clear="clearApoMute(true)"
          />
          <section v-if="s.mode !== 'apo'" id="stage-tuning" class="lv-stage">
            <header class="lv-stage__head">
              <span class="lv-stage__no" aria-hidden="true">01</span>
              <div class="lv-stage__title">
                <h2>主舞台 <small>拖一下，听变化</small></h2>
              </div>
              <span class="lv-stage__stamp" :class="{ 'is-live': s.state === 'running' && !s.emergency }">
                {{ s.emergency ? n.muted : s.state === "running" ? n.states.running : n.states[s.state] }}
              </span>
            </header>
            <div class="lv-arena">
              <div class="lv-arena__main">
                <NativeMedia
                  v-if="s.playback"
                  :snapshot="s"
                  :output="activeOutput"
                  :busy="muting || !!recordPending || stopping"
                  :pending="mediaPending"
                  :error="mediaError"
                  @media="media"
                >
                  <div class="lv-line">
                    <span v-if="!levels">{{ l.idle }}</span>
                    <span v-for="(v, i) of levels" :key="i">
                      {{ n.signal[i] }} · RMS {{ level(v, 0) }} dBFS · {{ l.peak }} {{ level(v, 2) }} dBFS
                    </span>
                  </div>
                  <p v-if="s.params.bypass !== undefined">{{ s.params.bypass ? m.original : m.enhanced }}</p>
                  <ParameterRack
                    v-if="!gui && quick.length"
                    :key="`${s.epoch}-${s.revision}-${!!pending}`"
                    :ids="quick"
                    :values="s.params"
                    :rate="s.rate"
                    :disabled="!editable"
                    @edit="edit"
                  />
                </NativeMedia>
                <SystemEqualizer
                  v-if="gui"
                  :snapshot="s"
                  :caps="caps"
                  :disabled="!editable || muting"
                  :gesture="gesture"
                  :tone="audition?.tone"
                  @dismiss="audition = undefined"
                  @edit="edit"
                />
                <NativeAdvanced
                  v-if="gui"
                  id="stage-pro"
                  :snapshot="s"
                  :gui="gui"
                  :connected="connected"
                  :refresh="refresh"
                  :applied-frame="appliedFrame"
                  :active-output="activeOutput"
                  :levels="levels"
                  :devices="devices"
                  :sources="sources"
                  :caps="caps"
                  :diagnostics="diagnostics"
                  :editable="editable"
                  :edit="edit"
                  :gesture="gesture"
                  :quick="quick"
                />
              </div>
              <aside class="lv-arena__side">
                <NativePresets
                  :snapshot="s"
                  :caps="caps"
                  :disabled="!editable"
                  @edit="edit"
                />
                <NativeRecording
                  v-if="
                    gui &&
                    (s.canRecord || s.recording !== 'off' || s.recordingInfo || recordPending || recordError)
                  "
                  id="stage-rec"
                  :snapshot="s"
                  :quick="gui"
                  :media-busy="!!mediaPending || stopping"
                  :pending="recordPending"
                  :error="recordError"
                  @record="record"
                />
              </aside>
            </div>
          </section>
          <div class="lv-quests">
            <NativeRecording
              v-if="!gui || s.mode === 'apo'"
              id="stage-rec"
              :snapshot="s"
              :quick="gui"
              :media-busy="!!mediaPending || stopping"
              :pending="recordPending"
              :error="recordError"
              @record="record"
            />
            <NativeAssistant
              v-if="s.mode === 'loopback'"
              v-show="!desk || !agentHidden"
              id="stage-agent"
              :key="agentSession"
              :panel="desk"
              :port="assistantPort"
              :output="s.outputSuppressed ? '仅分析，未输出' : ''"
              :levels="levels"
              @reset="agentSession++"
              @collapse="showAssistant(false)"
            />
          </div>
          <NativeAdvanced
            v-if="!gui || s.mode === 'apo'"
            id="stage-pro"
            :snapshot="s"
            :gui="gui"
            :connected="connected"
            :refresh="refresh"
            :applied-frame="appliedFrame"
            :active-output="activeOutput"
            :levels="levels"
            :devices="devices"
            :sources="sources"
            :caps="caps"
            :diagnostics="diagnostics"
            :editable="editable"
            :edit="edit"
            :gesture="gesture"
            :quick="quick"
          />
        </template>
      </template>
      <footer v-if="gui" class="lv-footer">
        <p>
          <strong>黑猫在日出天台值班</strong>
          <span>随时切回原声。</span>
        </p>
        <a class="lv-key lv-key--play lv-footer__go" href="#stage-tuning" @click="startTuning"><PixelIcon name="play" />调一下试试</a>
      </footer>
    </div>
  </main>
</template>
