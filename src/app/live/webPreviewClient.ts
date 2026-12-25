/**
 * 公开部署站点的网页体验版实时调音台客户端。
 *
 * 复用浏览器本地 DSP 引擎（LiveSession + WebGraph），把 Melodic Dubstep 作为「模拟系统音源」，
 * 通过与本机版 NativeConsole 相同的快照与回执协议驱动界面；所有音频处理都在浏览器本地完成，
 * 不连接任何本机宿主，也不接管系统声音。
 */
import { computed, ref, shallowRef, type Ref } from "vue";
import type { Reading } from "../../core/live/analysis";
import type { Patch } from "../../core/live/parameters";
import { errors, type Device, type Receipt } from "../../core/live/protocol";
import type { MediaAction } from "./nativeMedia";
import {
  validSnapshot,
  type Capabilities,
  type NativeSnapshot,
  type RecordingOperation,
} from "./nativeProtocol";
import type { NativeRoute } from "./nativeSources";
import { LiveSession } from "./session";
import {
  WEB_INPUT_ID,
  WEB_OUTPUT_ID,
  WEB_SOURCE_NAME,
  webPreviewCaps,
  webPreviewDevices,
} from "./webPreview";

/** 网页体验版额外提供的模拟音源播放控制。 */
export interface WebPreviewControls {
  readonly source: string;
  readonly playing: Ref<boolean>;
  readonly time: Ref<number>;
  readonly duration: Ref<number>;
  readonly toggle: () => void | Promise<void>;
}

const PERIOD = 480;
const BUFFER = 960;

/** 把 dB 值换成线性幅度，供界面电平表统一读取。 */
function amplitude(db: number | null | undefined) {
  return db === null || db === undefined || !Number.isFinite(db) ? 0 : Math.min(2, 10 ** (db / 20));
}

type Levels = [number[], number[], number[]];

/** 从浏览器分析读数提取三路电平：原始输入、处理后与最终混音。 */
function levelsOf(reading: Reading | null): Levels | null {
  if (!reading) return null;
  const row = (index: number) => {
    const channels = reading.meters[index]?.channels;
    const left = channels?.[0];
    const right = channels?.[1];
    return [amplitude(left?.levelDb), amplitude(right?.levelDb), amplitude(left?.peakDb), amplitude(right?.peakDb)];
  };
  const levels: Levels = [row(0), row(1), row(2)];
  return levels;
}

export function webPreviewClient() {
  const status = ref<"idle" | "waiting" | "authorized" | "expired">("authorized");
  const challenge = ref("");
  const connected = ref(false);
  const pending = ref("");
  const muting = ref(false);
  const error = ref<keyof typeof errors | "NETWORK" | "UNCONFIRMED" | "">("");
  const devices = shallowRef<Device[]>(webPreviewDevices());
  const caps = shallowRef<Capabilities>(webPreviewCaps());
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
  const ready = ref(false);
  const playing = ref(false);
  const time = ref(0);
  const duration = ref(0);
  const editable = computed(
    () =>
      !!snapshot.value &&
      ready.value &&
      ["ready", "running"].includes(snapshot.value.state) &&
      !pending.value &&
      !stopping.value &&
      !snapshot.value.emergency,
  );
  let session: LiveSession | null = null;
  let generation = 0;
  let sequence = 0;
  let callbacks = 0;
  let editSeq = 0;
  let frame = 4800n;
  let timer: number | undefined;
  let scheduled: number | undefined;
  let lastSyncAt = 0;
  const SYNC_INTERVAL = 80;

  const reason = (e: unknown): keyof typeof errors =>
    e instanceof Error && Object.hasOwn(errors, e.message) ? (e.message as keyof typeof errors) : "UNSUPPORTED";

  function readMedia() {
    const media = session?.current?.media;
    if (!media) return;
    playing.value = !media.paused;
    time.value = Number.isFinite(media.currentTime) ? media.currentTime : 0;
    duration.value = Number.isFinite(media.duration) ? media.duration : 0;
  }

  /**
   * 把浏览器引擎的真实状态映射为本机版界面使用的快照。
   *
   * 参数事务在途时，引擎修订号会先于回执变化；此时不发布新快照，等回执与快照一起更新，
   * 避免界面把手势判为中断。
   */
  function sync(force = false) {
    const s = session;
    if (!s || !s.rate) return;
    if (!ready.value && !["degraded", "faulted"].includes(s.state)) return;
    const state = s.getSnapshot();
    if (!force && pending.value && snapshot.value && state.revision > snapshot.value.revision) return;
    const reading = s.reading;
    if (reading && Number.isFinite(reading.frame)) frame = BigInt(Math.max(0, Math.trunc(reading.frame)));
    sequence += 1;
    callbacks += 1;
    const next: NativeSnapshot = {
      sessionId: s.sessionId,
      epoch: state.epoch,
      revision: state.revision,
      sequence,
      frame: String(frame),
      rate: s.rate,
      state: s.state,
      recording: "off",
      recordingVersion: 0,
      recordingInfo: null,
      recordFreeBytes: null,
      canRecord: false,
      emergency: state.emergency,
      channelId: "main",
      mode: "loopback",
      inputId: WEB_INPUT_ID,
      inputRate: s.rate,
      inputChannels: 2,
      inputPeriodFrames: PERIOD,
      outputId: WEB_OUTPUT_ID,
      outputSuppressed: false,
      micId: null,
      micGainDb: 0,
      callbacks,
      periodFrames: PERIOD,
      bufferFrames: BUFFER,
      takeover: true,
      params: { ...state.params },
      levels: levelsOf(reading),
    };
    try {
      validSnapshot(next, next.sessionId);
    } catch {
      return;
    }
    snapshot.value = next;
    connected.value = true;
    if (s.state === "faulted" && s.error) error.value = reason(Error(s.error));
    readMedia();
  }

  function publish(force = false) {
    lastSyncAt = performance.now();
    sync(force);
  }

  function tick() {
    readMedia();
    if (performance.now() - lastSyncAt >= 300) publish();
  }

  /** 启动浏览器引擎并载入 Melodic Dubstep 模拟系统音源，自动播放并开启监听。 */
  async function start() {
    if (session) return;
    const current = ++generation;
    status.value = "authorized";
    error.value = "";
    const s = new LiveSession();
    session = s;
    // 分析读数约 40 Hz；界面按约 12 Hz 合并发布，状态或修订变化时立即更新。
    s.subscribe(() => {
      if (generation !== current || session !== s) return;
      const state = s.getSnapshot();
      const shown = snapshot.value;
      const urgent =
        !shown ||
        state.state !== shown.state ||
        state.revision !== shown.revision ||
        state.emergency !== shown.emergency;
      const elapsed = performance.now() - lastSyncAt;
      if (urgent || elapsed >= SYNC_INTERVAL) {
        if (scheduled !== undefined) {
          window.clearTimeout(scheduled);
          scheduled = undefined;
        }
        publish();
      } else if (scheduled === undefined) {
        scheduled = window.setTimeout(() => {
          scheduled = undefined;
          if (generation === current && session === s) publish();
        }, SYNC_INTERVAL - elapsed);
      }
    });
    try {
      await s.open();
      if (generation !== current || session !== s) return;
      await s.load("demo");
      if (generation !== current || session !== s) return;
      // 监听耳机总线，让浏览器输出听到处理后的声音。
      await s.monitor(1);
      if (generation !== current || session !== s) return;
      ready.value = true;
      connected.value = true;
      publish(true);
      if (timer === undefined) timer = window.setInterval(tick, 150);
    } catch (e) {
      if (generation !== current || session !== s) return;
      ready.value = false;
      connected.value = false;
      error.value = reason(e);
      session = null;
      void s.close().catch(() => undefined);
      status.value = "idle";
    }
  }

  async function authorize(_selected?: NativeRoute) {
    void _selected;
    await start();
  }

  async function stop() {
    close();
    return true;
  }

  async function refresh(_all = false) {
    void _all;
    publish();
  }

  async function edit(patch: Patch) {
    const s = session;
    if (!s || !snapshot.value || !editable.value) return;
    const id = `web-${++editSeq}`;
    pending.value = id;
    error.value = "";
    try {
      const receipt = await s.applyWithId(patch, id, "手动", false);
      if (session !== s) return;
      // 回执与新修订的快照必须同时可见，手势才能连续核对而不是被判定为中断。
      lastReceipt.value = receipt;
      appliedFrame.value = receipt.appliedFrame;
      publish(true);
      // 等待手势与预设的侦听器读取回执后再清除在途标记。
      await Promise.resolve();
    } catch (e) {
      if (session === s) {
        error.value = reason(e);
        publish(true);
      }
    } finally {
      if (pending.value === id) pending.value = "";
    }
  }

  async function media(_action: MediaAction) {
    void _action;
  }

  async function record(_operation: RecordingOperation) {
    void _operation;
  }

  async function emergency() {
    const s = session;
    if (!s || muting.value || s.recording !== "off") return;
    muting.value = true;
    try {
      await s.panic(!s.emergency);
      if (session === s) publish(true);
    } catch (e) {
      if (session === s) error.value = reason(e);
    } finally {
      muting.value = false;
    }
  }

  async function clearApoMute(_confirm: boolean) {
    void _confirm;
    return false;
  }

  function close(_disconnect = true) {
    void _disconnect;
    generation++;
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
    if (scheduled !== undefined) {
      window.clearTimeout(scheduled);
      scheduled = undefined;
    }
    const s = session;
    session = null;
    void s?.close().catch(() => undefined);
    ready.value = false;
    status.value = "idle";
    connected.value = false;
    snapshot.value = undefined;
    pending.value = "";
    lastReceipt.value = undefined;
    appliedFrame.value = "";
    error.value = "";
    muting.value = false;
    stopping.value = false;
    playing.value = false;
    time.value = 0;
    duration.value = 0;
  }

  async function toggle() {
    const s = session;
    const media = s?.current?.media;
    if (!s || !media || !s.graph) return;
    try {
      if (media.paused) {
        await s.graph.context.resume();
        await media.play();
      } else {
        media.pause();
      }
      sync();
    } catch (e) {
      error.value = reason(e);
    }
  }

  const web: WebPreviewControls = { source: WEB_SOURCE_NAME, playing, time, duration, toggle };
  void start();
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
    web,
  };
}
