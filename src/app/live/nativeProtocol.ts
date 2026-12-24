import { checked, dictionary, type Patch } from "../../core/live/parameters";
import { maxFrame, type ApoObservation, type Capability, type Command, type Device, type Receipt } from "../../core/live/protocol";
import type { NativePlayback, NativeSnapshotView } from "../../core/live/diagnosticsAdapters";
import { validSystem } from "./nativeSources";

export interface NativeSnapshot extends NativeSnapshotView {
  frame: string;
  rate: number;
  sequence: number;
  periodFrames: number;
  bufferFrames: number;
  channelId: "main";
  apo?: ApoObservation;
  takeover?: true;
  canRecord?: boolean;
  recordFreeBytes?: string | null;
  recordingVersion?: number;
  recordingInfo?: {
    id: string;
    frames: string;
    startFrame: string;
    appliedFrame: string;
    queueFrames: number;
    capacityFrames: number;
    highWaterFrames: number;
    failure: string | null;
  } | null;
}
export type Capabilities = Record<string, Capability>;
export function validDevices(data: unknown): data is Device[] {
  return (
    Array.isArray(data) &&
    data.every(
      (d) =>
        typeof d?.id === "string" &&
        typeof d.label === "string" &&
        ["audioinput", "audiooutput"].includes(d.kind),
    )
  );
}
export function validCapabilities(data: unknown): data is Capabilities {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  return Object.values(data).every(
    (cap) =>
      cap &&
      typeof cap.supported === "boolean" &&
      typeof cap.backend === "string" &&
      ["unknown", "denied", "granted", "not-required"].includes(cap.authorization) &&
      Array.isArray(cap.range) &&
      cap.range.every(Number.isFinite) &&
      (cap.reasonCode === null || typeof cap.reasonCode === "string"),
  );
}
export const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
export const frame = (v: string) =>
  typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= BigInt(maxFrame);
export function validPlayback(value: unknown): value is NativePlayback {
  const p = value as NativePlayback;
  if (
    !p ||
    typeof p !== "object" ||
    Array.isArray(p) ||
    Object.keys(p).length !== 10 ||
    !counter(p.version) ||
    !counter(p.underruns) ||
    ![p.position, p.duration, p.appliedFrame].every(frame) ||
    typeof p.loop !== "boolean" ||
    typeof p.outputSuppressed !== "boolean" ||
    (p.state === "faulted" ? p.error !== "OVERLOAD" && p.error !== "INCOMPLETE_SESSION" : p.error !== null)
  )
    return false;
  if (p.source === "none") return p.state === "empty" && p.position === "0" && p.duration === "0" && !p.loop;
  return (
    (p.source === "demo" || p.source === "file") &&
    ["playing", "paused", "ended", "faulted"].includes(p.state) &&
    (p.state === "faulted" || (p.state === "ended") === (p.duration === p.position)) &&
    p.duration !== "0" &&
    BigInt(p.position) <= BigInt(p.duration)
  );
}
const apoKeys = [
  "attached",
  "reasonCode",
  "componentPid",
  "generation",
  "lockGeneration",
  "actualVersion",
  "desiredVersion",
  "actualMode",
  "desiredMode",
  "desiredGainDb",
  "actualGainDb",
  "actualFrame",
  "actualProcessed",
  "leaseActive",
  "emergencyLatched",
  "fault",
  "sampleRate",
  "channels",
];
const u32 = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffffffff;
const gainValue = (v: unknown) =>
  Number.isFinite(v) &&
  (v as number) >= -12 &&
  (v as number) <= 12 &&
  Math.abs(Math.round((v as number) / 0.1) * 0.1 - (v as number)) <= 1e-6;
/** 严格校验 APO 观测对象；未接入必须缺少接入特征，已接入必须存在真实组件回写标识。 */
export function validApo(a: unknown): a is ApoObservation {
  const o = a as ApoObservation;
  if (
    !o ||
    typeof o !== "object" ||
    Array.isArray(o) ||
    Object.keys(o).length !== apoKeys.length ||
    !apoKeys.every((key) => Object.hasOwn(o, key))
  )
    return false;
  if (
    typeof o.attached !== "boolean" ||
    ![null, "APO_NOT_LOADED", "APO_IDLE", "APO_FAULT"].includes(o.reasonCode) ||
    !u32(o.componentPid) ||
    !frame(o.generation) ||
    !u32(o.lockGeneration) ||
    !u32(o.actualVersion) ||
    !u32(o.desiredVersion) ||
    ![0, 1, 2].includes(o.actualMode) ||
    ![0, 1, 2].includes(o.desiredMode) ||
    !gainValue(o.desiredGainDb) ||
    !gainValue(o.actualGainDb) ||
    !frame(o.actualFrame) ||
    !frame(o.actualProcessed) ||
    typeof o.leaseActive !== "boolean" ||
    typeof o.emergencyLatched !== "boolean" ||
    typeof o.fault !== "boolean" ||
    ![0, 44100, 48000, 96000].includes(o.sampleRate) ||
    ![0, 1, 2].includes(o.channels) ||
    o.emergencyLatched !== (o.actualMode === 2)
  )
    return false;
  if (o.attached)
    return (
      o.reasonCode === null &&
      !o.fault &&
      o.generation !== "0" &&
      o.lockGeneration > 0 &&
      [44100, 48000, 96000].includes(o.sampleRate) &&
      [1, 2].includes(o.channels)
    );
  return o.fault ? o.reasonCode === "APO_FAULT" : o.reasonCode !== "APO_FAULT";
}
function validSource(s: NativeSnapshot) {
  if (!validSystem(s)) return false;
  const p = s.playback;
  if (s.mode === "apo")
    return (
      !!s.apo &&
      validApo(s.apo) &&
      s.inputId === null &&
      s.levels === undefined &&
      s.playback === undefined &&
      s.periodFrames === 0 &&
      s.bufferFrames === 0 &&
      (s.apo.attached ? s.apo.reasonCode === null : true)
    );
  if (s.apo !== undefined) return false;
  if (p !== undefined && (!validPlayback(p) || !frame(s.frame) || BigInt(s.frame) < BigInt(p.appliedFrame)))
    return false;
  if (s.mode === "silence") return s.inputId === null && s.levels === undefined && (!p || p.state === "empty");
  if (
    s.levels !== null &&
    !(
      Array.isArray(s.levels) &&
      s.levels.length === 3 &&
      s.levels.every((r) => Array.isArray(r) && r.length === 4 && r.every((v) => Number.isFinite(v) && v >= 0))
    )
  )
    return false;
  if (s.mode === "playback") return s.inputId === null && !!p && p.state !== "empty";
  return (
    (s.mode === "loopback" || (s.mode === "monitor" && s.inputId !== s.outputId)) &&
    !p &&
    typeof s.inputId === "string" &&
    /^[0-9a-f]{64}$/.test(s.inputId) &&
    [44100, 48000, 96000].includes(s.inputRate!) &&
    [1, 2].includes(s.inputChannels!) &&
    counter(s.inputPeriodFrames!) &&
    s.inputPeriodFrames! > 0
  );
}
// 只记录完整快照的本机接收时间。参数回执合并出的对象没有新的设备观测。
const observations = new WeakMap<NativeSnapshot, number>();
export function snapshotObservedAt(snapshot: NativeSnapshot) {
  return observations.get(snapshot);
}
export function validSnapshot(s: NativeSnapshot, id: string) {
  const valid =
    !!s &&
    s.sessionId === id &&
    typeof s.outputId === "string" &&
    /^[0-9a-f]{64}$/.test(s.outputId) &&
    validSource(s) &&
    counter(s.callbacks) &&
    s.callbacks > 0 &&
    s.channelId === "main" &&
    validRecording(s) &&
    [44100, 48000, 96000].includes(s.rate) &&
    [s.sequence, s.epoch, s.revision, s.periodFrames, s.bufferFrames].every(counter) &&
    frame(s.frame) &&
    typeof s.emergency === "boolean" &&
    ["idle", "preparing", "ready", "running", "stopping", "degraded", "faulted"].includes(s.state) &&
    (s.mode !== "apo" ||
      (Object.keys(s.params).length === 2 &&
        Object.hasOwn(s.params, "apo.eqOn") &&
        Object.hasOwn(s.params, "apo.eqGainDb"))) &&
    !!checked(s.params, s.rate);
  if (valid && !observations.has(s)) observations.set(s, performance.now());
  return valid;
}
// 先拒绝会话冲突，再跳过过期快照，避免乱序掩盖路由变化或未经确认的解锁。
export function snapshotOrder(last: NativeSnapshot | undefined, s: NativeSnapshot): "accept" | "conflict" | "stale" {
  if (!last) return "accept";
  if (last.mode === "apo" && s.mode !== "apo") return "conflict";
  const retarget =
    last.mode === "loopback" &&
    s.mode === "loopback" &&
    last.takeover === true &&
    s.takeover === true &&
    last.inputId === s.inputId &&
    last.inputRate === s.inputRate &&
    last.inputChannels === s.inputChannels &&
    last.micId === s.micId &&
    last.micGainDb === s.micGainDb &&
    last.outputSuppressed === s.outputSuppressed &&
    last.rate === s.rate;
  if (
    last.mode === "apo" &&
    last.emergency &&
    !s.emergency &&
    !(
      s.apo?.attached === true &&
      s.apo.emergencyLatched === false &&
      s.apo.actualMode !== 2 &&
      s.apo.desiredMode !== 2
    )
  )
    return "conflict";
  if (
    last.epoch === s.epoch &&
    ((last.mode !== s.mode && !(last.playback && s.playback && s.playback.version !== last.playback.version)) ||
      last.inputId !== s.inputId ||
      (!retarget && last.outputId !== s.outputId) ||
      last.inputRate !== s.inputRate ||
      last.inputChannels !== s.inputChannels ||
      last.micId !== s.micId ||
      last.micGainDb !== s.micGainDb ||
      last.outputSuppressed !== s.outputSuppressed ||
      last.rate !== s.rate)
  )
    return "conflict";
  if (
    s.epoch < last.epoch ||
    (s.epoch === last.epoch &&
      (s.sequence < last.sequence ||
        s.revision < last.revision ||
        (s.playback?.version ?? -1) < (last.playback?.version ?? -1) ||
        (s.recordingVersion ?? -1) < (last.recordingVersion ?? -1) ||
        BigInt(s.frame) < BigInt(last.frame)))
  )
    return "stale";
  return "accept";
}
export function validClearApoReceipt(data: unknown, s: NativeSnapshot) {
  const r = data as Record<string, unknown> | null;
  return (
    r?.status === "applied" &&
    r.cleared === true &&
    r.emergency === false &&
    r.epoch === s.epoch &&
    r.revision === s.revision &&
    typeof r.appliedFrame === "string" &&
    frame(r.appliedFrame)
  );
}
export function apoMuteCleared(s: NativeSnapshot | undefined) {
  return !!s && s.mode === "apo" && !s.emergency && s.apo?.attached === true && s.apo.emergencyLatched === false;
}
const takeId = (id: unknown) => typeof id === "string" && /^take-[a-f0-9]{32}$/.test(id);
function validRecording(s: NativeSnapshot) {
  const { recording, recordingVersion, canRecord, recordFreeBytes, recordingInfo: info } = s;
  if (canRecord !== undefined && typeof canRecord !== "boolean") return false;
  if (recordingVersion === undefined && recordFreeBytes === undefined && info === undefined)
    return recording === "off" && !canRecord;
  if (
    recordingVersion === undefined ||
    !counter(recordingVersion) ||
    (recordFreeBytes !== null && (recordFreeBytes === undefined || !frame(recordFreeBytes))) ||
    !["off", "arming", "active", "paused", "finalizing", "recoverable"].includes(recording)
  )
    return false;
  if (info === null) return recording !== "active" && recording !== "paused";
  return (
    !!info &&
    takeId(info.id) &&
    [info.frames, info.startFrame, info.appliedFrame].every(frame) &&
    [info.queueFrames, info.capacityFrames, info.highWaterFrames].every(counter) &&
    info.queueFrames <= info.capacityFrames &&
    info.highWaterFrames <= info.capacityFrames &&
    (info.failure === null || typeof info.failure === "string")
  );
}
export type RecordingOperation = "startRecording" | "pauseRecording" | "resumeRecording" | "stopRecording";
export function canSendRecording(s: NativeSnapshot, operation: RecordingOperation) {
  if (s.recordingVersion === undefined || !counter(s.recordingVersion + 1)) return false;
  if (operation === "stopRecording") return ["arming", "active", "paused"].includes(s.recording);
  if (!s.canRecord) return false;
  if (operation === "pauseRecording") return s.recording === "active";
  return (
    !s.emergency &&
    ["ready", "running"].includes(s.state) &&
    ((operation === "startRecording" && s.recording === "off") ||
      (operation === "resumeRecording" && s.recording === "paused"))
  );
}
export function recordingCommand(
  s: NativeSnapshot,
  operation: RecordingOperation,
  requestId: string,
  challenge: string,
) {
  const approval = operation === "startRecording" || operation === "resumeRecording";
  if (!canSendRecording(s, operation) || (approval && !/^[A-F0-9]{8}$/.test(challenge))) throw Error("INVALID_PARAM");
  return {
    version: 1,
    requestId,
    sessionId: s.sessionId,
    epoch: s.epoch,
    baseRevision: s.revision,
    operation,
    args: { recordingVersion: s.recordingVersion!, ...(approval && { challenge }) },
  };
}
export function validRecordingReceipt(
  data: unknown,
  command: ReturnType<typeof recordingCommand>,
  previousId: string | undefined,
) {
  const r = data as Record<string, unknown> | null;
  const values = r?.effectiveValues as Record<string, unknown> | null;
  const { operation } = command;
  const state = operation === "stopRecording" ? "off" : operation === "pauseRecording" ? "paused" : "active";
  return (
    r?.status === "applied" &&
    r.requestId === command.requestId &&
    r.epoch === command.epoch &&
    r.revision === command.baseRevision &&
    typeof r.appliedFrame === "string" &&
    frame(r.appliedFrame) &&
    r.recordingVersion === command.args.recordingVersion + 1 &&
    values?.recording === state &&
    takeId(values.takeId) &&
    (command.operation === "startRecording" || !previousId || values.takeId === previousId) &&
    typeof values.frames === "string" &&
    frame(values.frames)
  );
}
export function writable(cap: Capability | undefined) {
  return (
    cap?.supported === true &&
    ["granted", "not-required"].includes(cap.authorization) &&
    Array.isArray(cap.range) &&
    cap.range.length >= 2 &&
    cap.range.every(Number.isFinite) &&
    cap.range[0]! <= cap.range[1]!
  );
}
export function transaction(s: NativeSnapshot, caps: Capabilities, patch: Patch, requestId: string): Command {
  const edits = Object.entries(checked(patch, s.rate)).map(([param, value]) => {
    const cap = caps[param];
    if (!cap || !writable(cap) || !Object.hasOwn(s.params, param)) throw Error("UNSUPPORTED");
    if (value < cap.range[0]! || value > cap.range[1]!) throw Error("INVALID_PARAM");
    return { channelId: s.channelId, param, value };
  });
  return {
    version: 1,
    requestId,
    sessionId: s.sessionId,
    epoch: s.epoch,
    baseRevision: s.revision,
    operation: "applyTransaction",
    args: { edits },
  };
}
export function applyReceipt(s: NativeSnapshot, r: Receipt) {
  if (
    r.status !== "applied" ||
    r.epoch !== s.epoch ||
    !counter(r.revision) ||
    r.revision > s.revision + 1 ||
    !frame(r.appliedFrame) ||
    typeof r.requestId !== "string" ||
    !/^[\w-]{1,80}$/.test(r.requestId) ||
    (r.apo !== undefined && !validApo(r.apo))
  )
    throw Error("REVISION_CONFLICT");
  const values = checked(r.effectiveValues, s.rate);
  if (r.revision <= s.revision) return s;
  return {
    ...s,
    revision: r.revision,
    params: { ...s.params, ...values },
    ...(s.mode === "apo" && r.apo ? { apo: { ...r.apo } } : {}),
  };
}
export function groups(s: NativeSnapshot) {
  if (s.mode === "apo") return [];
  const ids = Object.keys(s.params).filter((id) => dictionary.has(id));
  return [
    ids.filter((id) => ["input.gainDb", "level", "bypass", "speech", "bass", "treble", "width"].includes(id)),
    ids.filter((id) => ["eqOff", "graphic31"].includes(id) || id.startsWith(s.params.graphic31 ? "g31." : "g10.")),
    ids.filter((id) => id === "peOff" || /^p\d+\./.test(id)),
    ids.filter((id) => ["hpfOn", "hpf", "gateOn", "gate", "noise", "essOn", "ess"].includes(id)),
    ids.filter((id) => ["compOn", "threshold", "ratio", "attack", "release", "makeup", "auto", "target"].includes(id)),
    // 主输出只接节目总线；录制总线另接录音器，耳机总线没有独立设备。
    ids.filter(
      (id) =>
        ["pan", "mute", "send0"].includes(id) ||
        ((s.canRecord || s.recording !== "off") && ["pre", "send2"].includes(id)),
    ),
  ];
}
