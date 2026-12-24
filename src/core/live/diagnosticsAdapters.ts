import type { DiagnosticInput, Level } from "./diagnostics";
import type { Snapshot } from "./protocol";

// 结构类型只依赖只读字段，避免 core 导入 Vue、DOM 或持有会话生命周期。
interface SourceView {
  media?: { paused: boolean; muted: boolean; volume: number };
  stream?: { getAudioTracks(): readonly { readyState: string; enabled: boolean }[] };
}
interface MeterView {
  channels: readonly { signal: string; levelDb: number | null }[];
}
export interface WebSessionView {
  getSnapshot(): Snapshot;
  selected: number;
  current: SourceView | null | undefined;
  mask: number;
  channel(index: number): Snapshot["params"];
  listening: number;
  output: string;
  graph: { context: { state: string; sinkId?: unknown } } | null;
  lastRead: number;
  reading: { selected: number; mask: number; meters: readonly MeterView[] } | null;
  error: string;
}
export interface NativePlayback {
  version: number;
  source: "none" | "demo" | "file";
  state: "empty" | "playing" | "paused" | "ended" | "faulted";
  position: string;
  duration: string;
  loop: boolean;
  appliedFrame: string;
  underruns: number;
  outputSuppressed: boolean;
  error: null | "OVERLOAD" | "INCOMPLETE_SESSION";
}
export interface NativeSnapshotView extends Snapshot {
  mode: "silence" | "monitor" | "playback" | "loopback" | "apo";
  outputSuppressed?: boolean;
  micId?: string | null;
  micGainDb?: number;
  playback?: NativePlayback;
  outputId: string;
  inputId: string | null;
  inputRate?: number;
  inputChannels?: number;
  inputPeriodFrames?: number;
  levels?: [number[], number[], number[]] | null;
  callbacks: number;
  rate: number;
  periodFrames: number;
  bufferFrames: number;
}

/** 仅供本地显示。按完整标识匹配设备，短码不参与路由或报告。 */
export function shortDeviceId(id: string) {
  if (!id) return "";
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return `#${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function base(s: Snapshot, surface: DiagnosticInput["surface"], observedAt: number): DiagnosticInput {
  const { sessionId, epoch, revision, emergency, params } = s;
  const result: DiagnosticInput = { surface, observedAt, sessionId, epoch, revision, emergency };
  if (params.mute === 0 || params.mute === 1) result.channelMuted = params.mute === 1;
  if (params.bypass === 0 || params.bypass === 1) result.bypass = params.bypass === 1;
  if (params.level !== undefined) result.faderDb = params.level;
  return result;
}

/** 取左右较响声道的 RMS（dBFS）。只有双声道均明确为数字零才能报告静音。 */
function loudest(meter?: MeterView): Level | undefined {
  if (meter?.channels.length !== 2) return;
  let max: Level = "silence";
  for (const c of meter.channels) {
    if (c.signal === "silence" && c.levelDb === null) continue;
    if (c.signal !== "signal" || c.levelDb === null || !Number.isFinite(c.levelDb)) return;
    max = max === "silence" ? c.levelDb : Math.max(max, c.levelDb);
  }
  return max;
}

/** observedAt 与 LiveSession.lastRead 同取 performance.now()。只读已有轨道，不请求授权。 */
export function fromWebSession(session: WebSessionView, observedAt: number): DiagnosticInput {
  const snapshot = session.getSnapshot();
  const result = base(snapshot, "W", observedAt);
  const { current, selected, mask, reading, listening, graph } = session;
  const { params } = snapshot;
  result.sourcePresent = !!current;
  if (current?.media) {
    result.paused = current.media.paused;
    result.sourceMuted = current.media.muted || current.media.volume === 0;
  }
  if (current?.stream) {
    try {
      const tracks = current.stream.getAudioTracks();
      result.track = tracks.length > 0;
      if (tracks.length) {
        const live = tracks.filter((t) => t.readyState === "live");
        if (!live.length) result.errors = { source: "DEVICE_LOST" };
        else result.sourceMuted = live.every((t) => !t.enabled);
      }
    } catch {
      result.errors = { source: "API_ERROR" };
    }
  }
  result.pageSink = {};
  if (session.output) result.pageSink.selected = session.output;
  const context = graph?.context;
  if (typeof context?.sinkId === "string" && context.sinkId) result.pageSink.actual = context.sinkId;
  if (context?.state === "suspended" || context?.state === "interrupted") result.pageSink.suspended = true;
  // error 可跨切源保留，仅在相符的当前状态下引用。
  if (snapshot.state === "faulted" && session.error === "OVERLOAD")
    result.errors = { ...result.errors, after: "OVERLOAD" };
  // degraded 没有携带掉线通道编号，不能归因到当前选择的空通道。
  if (listening === -1) result.monitoring = false;
  if (listening === 0 || listening === 1 || listening === 2) {
    result.monitoring = true;
    result.bus = listening;
    const send = params[`send${listening}`];
    if (current && send !== undefined) result.sendPercent = send;
    // 与 Mixer.send 一致，只有耳机总线受已接入通道的独听影响。
    if (current && listening === 1 && params.solo !== undefined) {
      result.soloExcluded =
        params.solo === 0 && [0, 1, 2, 3].some((i) => !!(mask & (1 << i)) && session.channel(i).solo === 1);
    }
    if (listening !== 0 && params.pre === 1) delete result.faderDb;
  }
  if (current && reading?.selected === selected && reading.mask === mask && mask & (1 << selected)) {
    const before = loudest(reading.meters[0]);
    const after = loudest(reading.meters[1]);
    // 14/15 平面始终来自节目总线，不能代替耳机或录制总线。
    const output = listening === 0 ? loudest(reading.meters[2]) : undefined;
    result.levels = { observedAt: session.lastRead };
    if (before !== undefined) result.levels.before = before;
    if (after !== undefined) result.levels.after = after;
    if (output !== undefined) result.levels.output = output;
  }
  return result;
}

function nativeMeters(rows: NonNullable<NativeSnapshotView["levels"]>, observedAt: number) {
  const levels: NonNullable<DiagnosticInput["levels"]> = { observedAt };
  // 每行前两项是左右 RMS。缺测或非法值不能按数字零处理。
  for (const [index, tap] of (["before", "after", "output"] as const).entries()) {
    const row = rows[index];
    if (!Array.isArray(row)) continue;
    const [left, right] = row;
    if (typeof left !== "number" || typeof right !== "number" || left < 0 || right < 0) continue;
    const rms = Math.max(left, right);
    if (Number.isFinite(rms)) levels[tap] = rms === 0 ? "silence" : 20 * Math.log10(rms);
  }
  return levels;
}

/** host-silence 会提交静默缓冲。帧号、设备 ID 和回调次数都不能证明物理可听。 */
export function fromNativeSnapshot(
  snapshot: NativeSnapshotView | null | undefined,
  observedAt: number,
): DiagnosticInput {
  if (!snapshot) return { surface: "N", observedAt };
  const result = base(snapshot, "N", observedAt);
  const { mode, playback } = snapshot;
  if (mode === "silence") {
    result.silenceMode = true;
    if (playback?.source === "none" && playback.state === "empty") result.sourcePresent = false;
  }
  if (snapshot.state === "degraded") result.errors = { endpoint: "DEVICE_LOST" };
  const running = snapshot.state === "running";
  if (mode === "loopback") {
    result.loopback = true;
    const { inputId, outputId, outputSuppressed, micId, micGainDb } = snapshot;
    if (running && typeof inputId === "string" && inputId.trim()) {
      result.sourcePresent = true;
      if (typeof micId === "string" && micId.trim()) {
        result.micMixed = true;
        if (typeof micGainDb === "number" && Number.isFinite(micGainDb)) result.micGainDb = micGainDb;
      }
      // 同端点只采集。缺失或互相矛盾的字段无法确认处理声去向。
      if (typeof outputId === "string" && outputId.trim() && outputSuppressed === (inputId === outputId)) {
        result.outputSuppressed = outputSuppressed;
        if (!outputSuppressed) result.activeOutput = outputId;
      }
    }
  } else if (running && snapshot.outputId) result.activeOutput = snapshot.outputId;
  if (
    mode === "playback" &&
    snapshot.inputId === null &&
    (playback?.source === "demo" || playback?.source === "file") &&
    ["playing", "paused", "ended", "faulted"].includes(playback.state)
  ) {
    // 只认当前播放状态，不从位置、循环、历史欠载或残留错误推断停播。
    result.sourcePresent = true;
    if (playback.state === "playing") result.playing = true;
    result.paused = playback.state === "paused";
    if (playback.state === "ended") result.ended = true;
    if (playback.state === "faulted") {
      const code = playback.error;
      const source = code === "OVERLOAD" || code === "INCOMPLETE_SESSION" ? code : "PLAYBACK_FAULT";
      result.errors = { ...result.errors, source };
    }
    if (playback.outputSuppressed === true) result.outputSuppressed = true;
  }
  if ((mode === "monitor" || mode === "playback" || mode === "loopback") && running) {
    if (mode === "monitor") result.sourcePresent = !!snapshot.inputId;
    if (mode !== "loopback" || result.activeOutput) result.monitoring = true;
    result.bus = 0;
    if (snapshot.params.send0 !== undefined) result.sendPercent = snapshot.params.send0;
    if (snapshot.levels) result.levels = nativeMeters(snapshot.levels, observedAt);
  }
  result.callbacks = snapshot.callbacks;
  result.rate = snapshot.rate;
  result.periodFrames = snapshot.periodFrames;
  result.bufferFrames = snapshot.bufferFrames;
  return result;
}
