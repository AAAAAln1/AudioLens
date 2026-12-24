import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mediaGate, published } from "./native-media.mjs";

const run = promisify(execFile);
async function pickLocal(exe, signal) {
  // 独立进程持有原生文件选择窗口。关闭控制端立即取消，路径只通过父子管道传递。
  const { stdout } = await run(exe, ["choose-media"], {
    signal,
    timeout: 90000,
    maxBuffer: 131072,
    windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, AUDIOLENS_PICK_MEDIA: "1" },
  });
  const response = JSON.parse(stdout);
  if (Object.keys(response).length !== 1 || typeof response.path !== "string") throw Error("PERMISSION_DENIED");
  return response.path;
}

export function mediaLink(options, exe, snapshot, rpc) {
  const discard = (request) => rpc("discardMedia", { request });
  return mediaGate({
    snapshot,
    demoPath: options?.demoPath,
    choose: options?.choose ?? ((signal) => pickLocal(exe, signal)),
    prepare: (command, path) => rpc("prepareMedia", { command, path }),
    abortPrepare: (id) => void discard(id).catch(() => undefined),
    discard,
    send: (command) => rpc("media", { command }),
  });
}

function ensure(valid) {
  if (!valid) throw Error("INCOMPLETE_SESSION");
}

// 心跳只能推进当前播放位置。换源、控制版本、自然结束和故障均需独立事件。
export function playbackUpdate(previous, current, event) {
  const last = previous?.playback;
  if (current.playback === undefined) {
    ensure(
      !event && last === undefined && current.mode !== "playback" && (!previous || current.mode === previous.mode),
    );
    return;
  }
  const p = published(current);
  if (!previous) {
    ensure(!event && p.state === "empty" && p.version === 0 && p.appliedFrame === "0" && p.underruns === 0);
  } else {
    ensure(last && last.outputSuppressed === p.outputSuppressed && last.underruns <= p.underruns);
    if (last.version === p.version) {
      ensure(["source", "duration", "loop", "appliedFrame"].every((k) => p[k] === last[k]));
      if (event) ensure(last.state === "playing" && (p.state === "faulted" || (!p.loop && p.state === "ended")));
      else ensure(last.state === p.state && last.error === p.error && last.underruns === p.underruns);
      if (last.state !== "playing") ensure(p.position === last.position);
      else if (!p.loop) ensure(BigInt(p.position) >= BigInt(last.position));
    } else {
      ensure(event && p.version === last.version + 1 && BigInt(p.appliedFrame) >= BigInt(previous.frame));
      ensure(!previous.emergency || ["paused", "empty"].includes(p.state));
    }
  }
  return { mode: current.mode, playback: Object.freeze({ ...p }) };
}
