import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { deviceName, useNativeMeters } from "./NativeAdvanced.vue";
import type NativeTakePanel from "./NativeTakePanel.vue";
import { nativeClient } from "../../app/live/nativeClient";
import { useNativeTuning } from "../../app/live/nativeTuning";
import { quickAvailable } from "../../app/live/nativeQuick";
import { webPreviewAvailable } from "../../app/live/webPreview";
import { sourceInventory, type NativeRoute } from "../../app/live/nativeSources";
import { prepareAudition, type Audition, type AuditionMode } from "../../app/live/systemEqualizer";
import { nativeConsoleSession } from "../../app/live/nativeConsoleSession";
import { inspectPlayback, readPlayback } from "../../app/live/computerPlayback";
import { writable } from "../../app/live/nativeProtocol";
import { errors } from "../../core/live/protocol";
import { nativeText as n } from "../i18n/catalog/native";
import { computerText as computer } from "../i18n/catalog/computerPlayback";
import { liveText as l } from "../i18n/catalog/live";

/** 管理调音台会话、设备状态及离开前的资源释放。 */
export function useNativeConsole(emit: (event: "back") => void) {
  const gui = quickAvailable();
  const webPreview = webPreviewAvailable();
  const { sources, loading, sourceError, loadSources, cancelSources } = sourceInventory();
  const native = ref(gui),
    root = ref<HTMLElement>();
  const client = nativeClient();
  const tuning = gui && !webPreview ? useNativeTuning(client) : undefined;
  const restored = computed(() => tuning?.restored.value ?? 0);
  const web = client.web;
  const webPlaying = computed(() => web?.playing.value ?? false);
  const webTime = computed(() => web?.time.value ?? 0);
  const webDuration = computed(() => web?.duration.value ?? 0);
  const webSourceName = computed(() => web?.source ?? "");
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
  const { lastReceipt, appliedFrame, editable, authorize, stop, stopping, refresh, emergency, close } = client;
  const { media, mediaPending, mediaError, record, recordPending, recordError } = client;
  const { clearing, apoError, clearApoMute } = client;
  const { gesture, assistantPort, edit, presetSnapshot, release, beforeManual, baseline, uncertain } =
    nativeConsoleSession(client, webPreview);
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
    // 网页体验版使用浏览器引擎，不锁定返回；导入与录音进行中仍禁止离开。
    if (webPreview) return importing.value || recording.value || !!mediaPending.value;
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
    if (mode && baseline.value && !(await beforeManual())) return;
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
  async function leave() {
    if (locked.value) return;
    if (baseline.value && !uncertain.value) await release();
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
    if (!code) return tuning?.warning.value ?? "";
    if (webPreview) return Object.hasOwn(errors, code) ? errors[code as keyof typeof errors] : code;
    if (gui && code === "PERMISSION_DENIED" && offline.value) return n.quick.denied;
    if (gui && code !== "NETWORK" && code !== "UNCONFIRMED") return errors[code];
    return code === "NETWORK" || code === "UNCONFIRMED" ? n[code] : `${code} · ${errors[code]}`;
  });
  const emergencyLabel = computed(() =>
    webPreview
      ? s.value?.emergency
        ? l.restore
        : muting.value
          ? n.muting
          : l.panic
      : s.value?.emergency
        ? n.muted
        : muting.value
          ? n.muting
          : l.panic,
  );
  function setupPlayback() {
    const card = root.value?.querySelector<HTMLElement>(".computer");
    if (!card) return;
    const steps = card.querySelector<HTMLDetailsElement>(".computer__install details");
    if (steps) steps.open = true;
    card.scrollIntoView?.({ block: "start" });
    const target = steps?.querySelector("summary") ?? card.querySelector<HTMLElement>("select:enabled, a");
    (target ?? card.querySelector<HTMLButtonElement>("button:enabled"))?.focus({ preventScroll: true });
  }
  async function choose(value: boolean) {
    if (locked.value) return;
    if (baseline.value && !uncertain.value) await release();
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

  return {
    root,
    panel,
    gui,
    webPreview,
    native,
    desk,
    railW,
    agentW,
    beginDeskDrag,
    resetDesk,
    nudgeDesk,
    agentHidden,
    agentSession,
    showAssistant,
    assistantPort,
    presetSnapshot,
    beforeManual,
    baseline,
    uncertain,
    flushTuning: () => tuning?.flushConfirmed() ?? true,
    startTuning,
    setupPlayback,
    choose,
    leave,
    locked,
    offline,
    connected,
    lost,
    status,
    challenge,
    confirmed,
    importing,
    message,
    restored,
    disconnect,
    sources,
    loading,
    loadSources,
    activeOutput,
    devices,
    managed,
    stopBlocked,
    verifyReturn,
    savedTake,
    authorize,
    start,
    stopAudio,
    stopLabel,
    stopping,
    close,
    refresh,
    emergency,
    emergencyLabel,
    muting,
    web,
    webPlaying,
    webTime,
    webDuration,
    webSourceName,
    media,
    mediaPending,
    mediaError,
    recording,
    record,
    recordPending,
    recordError,
    clearing,
    apoError,
    clearApoMute,
    audition,
    s,
    caps,
    gesture,
    quick,
    diagnostics,
    levels,
    editable,
    edit,
    pending,
    appliedFrame,
    lastReceipt,
  };
}
