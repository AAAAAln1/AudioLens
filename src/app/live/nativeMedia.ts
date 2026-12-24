import { counter, frame, validPlayback, type NativeSnapshot } from "./nativeProtocol";

export type MediaAction =
  | { operation: "loadMedia"; source: "demo" | "file" }
  | { operation: "pauseMedia" | "playMedia" | "unloadMedia" }
  | { operation: "seekMedia"; position: string }
  | { operation: "loopMedia"; loop: boolean };

export function canSendMedia(s: NativeSnapshot, action: MediaAction) {
  const p = s.playback;
  if (!p || s.mode === "monitor" || !counter(p.version + 1)) return false;
  if (action.operation === "pauseMedia") return p.state === "playing";
  if (action.operation === "unloadMedia") return p.state !== "empty" && s.recording === "off";
  if (s.emergency || !["ready", "running"].includes(s.state)) return false;
  switch (action.operation) {
    case "loadMedia":
      return s.recording === "off" && (action.source === "demo" || action.source === "file");
    case "playMedia":
      return p.state === "paused" || p.state === "ended";
    case "seekMedia":
      return s.recording === "off" && frame(action.position) && BigInt(action.position) < BigInt(p.duration);
    case "loopMedia":
      return typeof action.loop === "boolean" && (p.state === "playing" || p.state === "paused");
    default:
      return false;
  }
}

export function mediaCommand(s: NativeSnapshot, action: MediaAction, requestId: string) {
  if (!canSendMedia(s, action)) throw Error("INVALID_PARAM");
  // 仅发送协议字段，文件对话框和路径均由 Windows 宿主持有。
  return {
    version: 1,
    requestId,
    sessionId: s.sessionId,
    epoch: s.epoch,
    baseRevision: s.revision,
    operation: action.operation,
    args: {
      playbackVersion: s.playback!.version,
      ...(action.operation === "loadMedia" && { source: action.source }),
      ...(action.operation === "seekMedia" && { position: action.position }),
      ...(action.operation === "loopMedia" && { loop: action.loop }),
    },
  };
}

export function validMediaReceipt(data: unknown, command: ReturnType<typeof mediaCommand>, s: NativeSnapshot) {
  const r = data as Record<string, unknown> | null;
  const values = r?.effectiveValues as Record<string, unknown> | null;
  const p = values?.playback;
  const prev = s.playback;
  const { operation, args } = command;
  if (
    !prev ||
    r?.status !== "applied" ||
    Object.keys(r).length !== 6 ||
    !values ||
    Object.keys(values).length !== 1 ||
    r.requestId !== command.requestId ||
    r.epoch !== command.epoch ||
    r.revision !== command.baseRevision ||
    !validPlayback(p) ||
    p.version !== args.playbackVersion + 1 ||
    r.appliedFrame !== p.appliedFrame ||
    BigInt(p.appliedFrame) < BigInt(s.frame) ||
    p.underruns < prev.underruns ||
    p.outputSuppressed !== prev.outputSuppressed
  )
    return false;
  if (operation === "unloadMedia") return p.state === "empty";
  if (operation === "loadMedia")
    return p.source === args.source && p.state === "playing" && p.position === "0" && !p.loop;
  if (p.source !== prev.source || p.duration !== prev.duration || p.loop !== (args.loop ?? prev.loop)) return false;
  // 连续播放时边界可能在上一快照之后，甚至已经跨过循环点。
  switch (operation) {
    case "pauseMedia":
      return p.state === "paused" && (prev.loop || BigInt(p.position) >= BigInt(prev.position));
    case "playMedia":
      return p.state === "playing" && p.position === (prev.state === "ended" ? "0" : prev.position);
    case "seekMedia":
      return p.position === args.position && p.state === (prev.state === "playing" ? "playing" : "paused");
    case "loopMedia":
      return p.state === prev.state && (prev.state === "playing" || p.position === prev.position);
  }
}

export function mediaTime(frames: string, rate: number) {
  const ms = (BigInt(frames) * 1000n) / BigInt(rate);
  const clock = [ms / 3600000n, (ms / 60000n) % 60n, (ms / 1000n) % 60n];
  return clock.map((v) => String(v).padStart(2, "0")).join(":") + "." + String(ms % 1000n).padStart(3, "0");
}
