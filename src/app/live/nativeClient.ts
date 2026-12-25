import { computed, ref, shallowRef } from "vue";
import type { Patch } from "../../core/live/parameters";
import { errors, type Device, type Receipt } from "../../core/live/protocol";
import { nativeAvailable } from "./nativeGate";
import { quickAvailable } from "./nativeQuick";
import { api, nativeHttp } from "./nativeHttp";
import { matchesRoute, validRoute, type NativeRoute } from "./nativeSources";
import { showcaseAvailable, showcaseCaps, showcaseDevices, showcaseSnapshot } from "./showcase";
import { canSendMedia, mediaCommand, validMediaReceipt, type MediaAction } from "./nativeMedia";
import {
  apoMuteCleared,
  applyReceipt,
  canSendRecording,
  recordingCommand,
  validRecordingReceipt,
  type RecordingOperation,
  counter,
  frame,
  transaction,
  snapshotOrder,
  validCapabilities,
  validClearApoReceipt,
  validDevices,
  validSnapshot,
  type Capabilities,
  type NativeSnapshot,
} from "./nativeProtocol";

const randomHex = (size: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(size)), (n) => n.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
const reason = (e: unknown) =>
  e instanceof Error && Object.hasOwn(errors, e.message) ? (e.message as keyof typeof errors) : "NETWORK";

export function nativeClient() {
  if (showcaseAvailable()) return showcaseClient();
  const status = ref<"idle" | "waiting" | "authorized" | "expired">("idle");
  const challenge = ref(""),
    connected = ref(false),
    pending = ref(""),
    muting = ref(false);
  const error = ref<keyof typeof errors | "NETWORK" | "UNCONFIRMED" | "">("");
  const devices = shallowRef<Device[]>([]),
    caps = shallowRef<Capabilities>({});
  const lastReceipt = shallowRef<Receipt>();
  const snapshot = shallowRef<NativeSnapshot>(),
    appliedFrame = ref("");
  const recordPending = shallowRef<{ operation: RecordingOperation; challenge: string }>();
  const recordError = ref<typeof error.value>("");
  const mediaPending = shallowRef<MediaAction>();
  const mediaError = ref<typeof error.value>("");
  const stopping = ref(false);
  const clearing = ref(false);
  const apoError = ref<typeof error.value>("");
  const editable = computed(
    () =>
      !!snapshot.value &&
      ["ready", "running"].includes(snapshot.value.state) &&
      !pending.value &&
      !stopping.value &&
      !snapshot.value.emergency &&
      (snapshot.value.mode !== "apo" ||
        (snapshot.value.apo?.attached === true && snapshot.value.apo.emergencyLatched === false)),
  );
  // 令牌不进入 Vue 状态。每轮审批有独立的生命周期，旧请求不得回写新会话。
  const http = nativeHttp(expire);
  const { active, request } = http;
  let sessionId = "",
    generation = 0;
  let route: NativeRoute | undefined;
  let socket: WebSocket | undefined,
    retry = 0,
    poll = 0,
    delay = 500;
  let reading = false,
    again = false,
    inventory = false;
  let unconfirmed = "";
  function close(disconnect = true) {
    http.clear(disconnect);
    generation++;
    sessionId = challenge.value = pending.value = appliedFrame.value = unconfirmed = "";
    route = undefined;
    stopping.value = false;
    status.value = "idle";
    error.value = "";
    recordPending.value = undefined;
    recordError.value = "";
    mediaPending.value = undefined;
    mediaError.value = "";
    clearing.value = false;
    apoError.value = "";
    lastReceipt.value = undefined;
    snapshot.value = undefined;
    caps.value = {};
    devices.value = [];
    connected.value = muting.value = reading = again = inventory = false;
    window.clearTimeout(retry);
    retry = 0;
    delay = 500;
    window.clearInterval(poll);
    const old = socket;
    socket = undefined;
    old?.close();
  }
  function expire() {
    close(false);
    status.value = "expired";
  }
  function supersede() {
    unconfirmed = pending.value;
    pending.value = "";
    error.value = "UNCONFIRMED";
  }
  function accept(s: NativeSnapshot) {
    if (!validSnapshot(s, sessionId)) throw Error("INVALID_PARAM");
    if (quickAvailable() && !matchesRoute(s, route)) {
      if (
        route?.kind !== "loopback" ||
        route.takeover !== true ||
        s.mode !== "loopback" ||
        s.takeover !== true ||
        s.inputId !== route.inputId ||
        s.micId !== route.micId ||
        s.micGainDb !== route.micGainDb ||
        s.outputSuppressed !== false
      )
        throw Error("REVISION_CONFLICT");
      route = { ...route, outputId: s.outputId };
      inventory = true;
      again = true;
    }
    const last = snapshot.value;
    const order = snapshotOrder(last, s);
    if (order === "conflict") throw Error("REVISION_CONFLICT");
    if (order === "stale") return;
    if (last && s.epoch !== last.epoch) {
      appliedFrame.value = "";
      recordPending.value = undefined;
      recordError.value = "";
      mediaPending.value = undefined;
      mediaError.value = "";
      caps.value = {};
      void refresh(true);
    }
    if (recordPending.value?.challenge && s.recording === "active") recordPending.value.challenge = "";
    // 快照可能越过丢失的回执，只恢复权威值，不把该请求标记为成功。
    if (
      last &&
      pending.value &&
      (s.epoch !== last.epoch || s.revision > last.revision || !["ready", "running"].includes(s.state))
    ) {
      supersede();
    }
    const apoCapsChanged =
      !!last &&
      s.mode === "apo" &&
      Object.keys(caps.value).length > 0 &&
      (last.apo?.attached !== s.apo?.attached || last.apo?.reasonCode !== s.apo?.reasonCode);
    snapshot.value = s;
    if (apoCapsChanged) void refresh(true);
    if (last?.mode !== s.mode) schedulePoll(s);
  }
  function schedulePoll(s?: NativeSnapshot) {
    window.clearInterval(poll);
    poll = window.setInterval(
      () => {
        if (!reading) void refresh();
      },
      s && s.mode !== "silence" ? 100 : 2000,
    );
  }
  async function refresh(all = false) {
    if (!active() || stopping.value) return;
    inventory ||= all;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    const current = generation;
    try {
      do {
        again = false;
        const full = inventory || !snapshot.value;
        inventory = false;
        const [state, list, info] = await Promise.all([
          request(`/sessions/${encodeURIComponent(sessionId)}`),
          full && request("/devices"),
          full && request("/capabilities"),
        ]);
        if (current !== generation) return;
        if (list && info) {
          if (!validDevices(list.data) || !validCapabilities(info.data)) throw Error("INVALID_PARAM");
          devices.value = list.data;
          caps.value = info.data;
        }
        accept(state.data);
        if (!socket) connect();
      } while (again && current === generation);
    } catch (e) {
      if (current === generation && !stopping.value) {
        inventory = true;
        error.value = reason(e);
        if (quickAvailable() && snapshot.value && error.value === "DEVICE_LOST") {
          snapshot.value = { ...snapshot.value, state: "degraded", levels: null, emergency: true };
          if (pending.value) supersede();
        }
      }
    } finally {
      if (current === generation) reading = false;
    }
  }
  function receipt(r: Receipt) {
    const s = snapshot.value!;
    snapshot.value = applyReceipt(s, r);
    if (r.revision < s.revision) return;
    lastReceipt.value = r;
    appliedFrame.value = r.appliedFrame;
    if (error.value === "UNCONFIRMED" && r.requestId === unconfirmed) error.value = "";
    if (pending.value === r.requestId) pending.value = "";
    else if (pending.value && r.revision > s.revision) supersede();
  }
  function connect() {
    if (!active() || !snapshot.value || retry) return;
    const reconnect = () => {
      connected.value = false;
      socket = undefined;
      retry = window.setTimeout(() => {
        retry = 0;
        connect();
      }, delay);
      delay = Math.min(delay * 2, 1000);
    };
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${api}/events`);
    } catch {
      reconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (ws !== socket || !active()) return;
      ws.send(http.subscribe(snapshot.value!.sequence));
      connected.value = true;
      delay = 500;
    };
    ws.onclose = () => {
      if (ws === socket) reconnect();
    };
    ws.onerror = () => {
      if (ws === socket) ws.close();
    };
    ws.onmessage = ({ data }) => {
      if (ws !== socket || !active()) return;
      const s = snapshot.value!;
      try {
        if (typeof data !== "string" || data.length > 262144) throw Error();
        const event = JSON.parse(data);
        if (!counter(event.sequence) || !counter(event.epoch) || !counter(event.revision) || !frame(event.frame))
          throw Error();
        if (event.epoch < s.epoch || (event.epoch === s.epoch && event.sequence <= s.sequence)) return;
        if (event.kind === "recording" || event.kind === "playback") {
          void refresh();
          return;
        }
        const p = event.payload;
        // 宿主退出后设备列表可能已无法读取。先锁住旧图，再仅获取会话快照核对。
        if (event.kind === "error" && event.epoch === s.epoch) {
          if (pending.value) supersede();
          snapshot.value = { ...s, state: "degraded", emergency: true, sequence: event.sequence };
          error.value = reason(Error(p?.reasonCode ?? "DEVICE_LOST"));
          connected.value = false;
          void refresh();
          return;
        }
        if (
          event.kind === "snapshot" &&
          p.sequence === event.sequence &&
          p.epoch === event.epoch &&
          p.revision === event.revision
        )
          accept(p);
        else if (
          event.kind === "applied" &&
          event.sequence === s.sequence + 1 &&
          p.epoch === event.epoch &&
          p.revision === event.revision
        ) {
          receipt(p);
          snapshot.value = {
            ...snapshot.value!,
            sequence: event.sequence,
            frame: BigInt(event.frame) > BigInt(s.frame) ? event.frame : s.frame,
          };
        } else void refresh(true);
      } catch {
        void refresh(true);
      }
    };
  }
  async function authorize(selected?: NativeRoute) {
    if (!nativeAvailable() || sessionId || status.value === "waiting") return;
    close();
    const current = generation;
    status.value = "waiting";
    try {
      if (selected !== undefined && (!quickAvailable() || !validRoute(selected))) throw Error("INVALID_PARAM");
      route = selected && { ...selected };
      challenge.value = randomHex(4);
      const { data } = await request("/authorize", { challenge: challenge.value, route });
      if (current !== generation) return;
      sessionId = http.bind(data);
      status.value = "authorized";
      challenge.value = "";
      // 静音时可能没有控制事件，定期读取真实帧位置，不按墙钟推算。
      await refresh(true);
      if (current !== generation || !active()) return;
      if (!snapshot.value) schedulePoll();
    } catch (e) {
      if (current !== generation) return;
      close();
      error.value = reason(e);
    }
  }
  async function stop() {
    const s = snapshot.value;
    if (
      !quickAvailable() ||
      !s ||
      !active() ||
      stopping.value ||
      mediaPending.value ||
      recordPending.value ||
      !["off", "recoverable"].includes(s.recording)
    )
      return false;
    const current = generation;
    stopping.value = true;
    try {
      const { data } = await request("/stop", { sessionId, epoch: s.epoch }, true);
      if (current !== generation || data?.state !== "idle") throw Error("INCOMPLETE_SESSION");
      close(false);
      return true;
    } catch (e) {
      if (current === generation) {
        // 宿主关流后无法证实已归还时，解除旧会话的控制，向界面保留失败原因。
        if (s.takeover && reason(e) === "INCOMPLETE_SESSION") close();
        error.value = reason(e) === "NETWORK" ? "UNCONFIRMED" : reason(e);
      }
      return false;
    } finally {
      if (current === generation) stopping.value = false;
    }
  }
  async function edit(patch: Patch) {
    if (!editable.value || !active()) return;
    const current = generation;
    const id = randomHex(16);
    error.value = "";
    unconfirmed = "";
    pending.value = id;
    try {
      const command = transaction(snapshot.value!, caps.value, patch, id);
      const { data, status: code } = await request("/commands", command);
      if (current !== generation || code === 202 || (pending.value !== id && unconfirmed !== id)) return;
      if (
        code !== 200 ||
        data.requestId !== id ||
        data.epoch !== command.epoch ||
        data.revision !== command.baseRevision + 1
      )
        throw Error("REVISION_CONFLICT");
      receipt(data);
    } catch (e) {
      if (current !== generation || (pending.value !== id && unconfirmed !== id)) return;
      pending.value = "";
      error.value = reason(e);
      void refresh();
    }
  }
  async function media(action: MediaAction) {
    const s = snapshot.value;
    if (!s || !active() || stopping.value || mediaPending.value || !canSendMedia(s, action)) return;
    if ((muting.value || recordPending.value) && action.operation !== "pauseMedia") return;
    const current = generation;
    const command = mediaCommand(s, action, randomHex(16));
    mediaPending.value = action;
    mediaError.value = "";
    try {
      const { status: code, data } = await request("/commands", command, true);
      if (code !== 200 || !validMediaReceipt(data, command, s)) throw Error();
    } catch (e) {
      if (mediaPending.value === action) {
        const code = reason(e);
        mediaError.value = code === "NETWORK" ? "UNCONFIRMED" : code;
      }
    } finally {
      // 回执只确认操作边界。实时位置、模式及表头始终来自同一帧快照。
      if (current === generation) await refresh();
      if (mediaPending.value === action) mediaPending.value = undefined;
    }
  }
  async function record(operation: RecordingOperation) {
    const s = snapshot.value;
    if (!s || !active() || stopping.value || !canSendRecording(s, operation)) return;
    if (mediaPending.value && operation === "startRecording") return;
    // 停止可以越过尚未返回的暂停或继续请求，不占用调参或紧急静音通道。
    if (recordPending.value && (operation !== "stopRecording" || recordPending.value.operation === operation)) return;
    const current = generation;
    const approval = operation === "startRecording" || operation === "resumeRecording";
    const action = { operation, challenge: approval ? randomHex(4) : "" };
    recordPending.value = action;
    recordError.value = "";
    try {
      const command = recordingCommand(s, operation, randomHex(16), action.challenge);
      const { status: code, data } = await request("/commands", command, true);
      if (code !== 200 || !validRecordingReceipt(data, command, s.recordingInfo?.id)) throw Error();
    } catch (e) {
      if (recordPending.value === action) {
        const code = reason(e);
        recordError.value = code === "NETWORK" ? "UNCONFIRMED" : code;
      }
    } finally {
      // 即使回执有效也不推算录音状态；超时和乱序同样只读回快照。
      if (current === generation) await refresh();
      if (recordPending.value === action) recordPending.value = undefined;
    }
  }
  async function emergency() {
    if (!active() || muting.value || snapshot.value?.emergency) return;
    const current = generation;
    muting.value = true;
    try {
      await request("/emergency", {});
      if (current === generation) await refresh();
    } catch (e) {
      if (current === generation) error.value = reason(e);
    } finally {
      if (current === generation) muting.value = false;
    }
  }
  // 仅在已锁存且用户明确确认后解除全局 APO 紧急静音；不自动恢复、不重试。
  async function clearApoMute(confirm: boolean) {
    const s = snapshot.value;
    if (
      confirm !== true ||
      clearing.value ||
      !active() ||
      !s ||
      s.mode !== "apo" ||
      !s.apo ||
      !s.apo.attached ||
      !s.apo.emergencyLatched
    )
      return false;
    const current = generation;
    clearing.value = true;
    apoError.value = "";
    try {
      const { data, status: code } = await request("/apo/clear-emergency", { sessionId, confirm: true }, true);
      if (current !== generation) return false;
      if (code !== 200 || !validClearApoReceipt(data, s)) throw Error("INCOMPLETE_SESSION");
      await refresh();
      if (!apoMuteCleared(snapshot.value)) {
        apoError.value = "INCOMPLETE_SESSION";
        return false;
      }
      return true;
    } catch (e) {
      if (current === generation) {
        const code = reason(e);
        apoError.value = code === "NETWORK" ? "UNCONFIRMED" : code;
      }
      return false;
    } finally {
      if (current === generation) clearing.value = false;
    }
  }
  return {
    status,
    challenge,
    connected,
    pending,
    muting,
    error,
    devices,
    caps,
    snapshot,
    lastReceipt,
    appliedFrame,
    editable,
    media,
    mediaPending,
    mediaError,
    record,
    recordPending,
    recordError,
    authorize,
    stop,
    stopping,
    refresh,
    edit,
    emergency,
    clearing,
    apoError,
    clearApoMute,
    close,
  };
}

/**
 * 公开部署站点的本机版界面演示客户端：只维护本地演示快照，不连接本机宿主。
 * 参数调整在页面内做视觉回显，不会产生任何真实声音或系统设备操作。
 */
function showcaseClient() {
  const status = ref<"idle" | "waiting" | "authorized" | "expired">("authorized");
  const challenge = ref("");
  const connected = ref(true);
  const pending = ref("");
  const muting = ref(false);
  const error = ref<keyof typeof errors | "NETWORK" | "UNCONFIRMED" | "">("");
  const devices = shallowRef<Device[]>(showcaseDevices());
  const caps = shallowRef<Capabilities>(showcaseCaps());
  const lastReceipt = shallowRef<Receipt>();
  const snapshot = shallowRef<NativeSnapshot>();
  const appliedFrame = ref("");
  const recordPending = shallowRef<{ operation: RecordingOperation; challenge: string }>();
  const recordError = ref<typeof error.value>("");
  const mediaPending = shallowRef<MediaAction>();
  const mediaError = ref<typeof error.value>("");
  const stopping = ref(false);
  const clearing = ref(false);
  const apoError = ref<typeof error.value>("");
  const editable = computed(
    () =>
      !!snapshot.value &&
      ["ready", "running"].includes(snapshot.value.state) &&
      !pending.value &&
      !stopping.value &&
      !snapshot.value.emergency,
  );
  let editSeq = 0;
  let sequence = 0;
  let timer: number | undefined;
  function install(next: NativeSnapshot) {
    validSnapshot(next, next.sessionId);
    snapshot.value = next;
  }
  function start() {
    const demo = showcaseSnapshot();
    sequence = demo.sequence;
    install(demo);
    devices.value = showcaseDevices();
    caps.value = showcaseCaps();
    status.value = "authorized";
    error.value = "";
    if (timer === undefined) {
      // 本机宿主会持续推送快照；展示模式用轻量节拍维持电平与运行状态显示。
      timer = window.setInterval(() => {
        const s = snapshot.value;
        if (!s || s.state !== "running") return;
        sequence += 1;
        install({ ...s, sequence, frame: String(BigInt(s.frame) + 480n) });
      }, 400);
    }
  }
  start();
  async function authorize(_selected?: NativeRoute) {
    void _selected;
    start();
  }
  async function stop() {
    snapshot.value = undefined;
    status.value = "idle";
    return true;
  }
  async function refresh(_all = false) {
    void _all;
    // 展示数据固定，无需刷新。
  }
  async function edit(patch: Patch) {
    const s = snapshot.value;
    if (!s || !editable.value) return;
    const id = `showcase-${++editSeq}`;
    pending.value = id;
    const revision = s.revision + 1;
    lastReceipt.value = {
      status: "applied",
      requestId: id,
      epoch: s.epoch,
      revision,
      appliedFrame: s.frame,
      effectiveValues: { ...patch },
    };
    install({ ...s, revision, sequence: ++sequence, params: { ...s.params, ...patch } });
    // 等待手势与预设的侦听器读取回执后再清除在途标记。
    await Promise.resolve();
    if (pending.value === id) pending.value = "";
  }
  async function media(_action: MediaAction) {
    void _action;
  }
  async function record(_operation: RecordingOperation) {
    void _operation;
  }
  async function emergency() {
    const s = snapshot.value;
    if (!s || s.emergency) return;
    install({ ...s, emergency: true, sequence: ++sequence });
  }
  async function clearApoMute(_confirm: boolean) {
    void _confirm;
    return false;
  }
  function close(_disconnect = true) {
    void _disconnect;
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
    status.value = "idle";
    snapshot.value = undefined;
    pending.value = "";
    lastReceipt.value = undefined;
    devices.value = [];
    caps.value = {};
  }
  return {
    status,
    challenge,
    connected,
    pending,
    muting,
    error,
    devices,
    caps,
    snapshot,
    lastReceipt,
    appliedFrame,
    editable,
    media,
    mediaPending,
    mediaError,
    record,
    recordPending,
    recordError,
    authorize,
    stop,
    stopping,
    refresh,
    edit,
    emergency,
    clearing,
    apoError,
    clearApoMute,
    close,
  };
}
