import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { frame } from "./native-recording.mjs";

const DEMO_SHA256 = "29361a2dcaace67459e039836b076fef552fb3a0a8f8c39bde37d20adadcb351";
const fields = {
  loadMedia: ["playbackVersion", "source"],
  pauseMedia: ["playbackVersion"],
  playMedia: ["playbackVersion"],
  seekMedia: ["playbackVersion", "position"],
  loopMedia: ["playbackVersion", "loop"],
  unloadMedia: ["playbackVersion"],
};
const playbackFields = [
  "version",
  "source",
  "state",
  "position",
  "duration",
  "loop",
  "appliedFrame",
  "underruns",
  "outputSuppressed",
  "error",
];
const counter = (value) => Number.isSafeInteger(value) && value >= 0;
const validId = (value) => typeof value === "string" && /^[\w-]{1,80}$/.test(value);
export const isMediaOperation = (op) => typeof op === "string" && Object.hasOwn(fields, op);

function check(ok, code = "INCOMPLETE_SESSION") {
  if (!ok) throw Error(code);
}

function exact(value, keys) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

// HTTP 与宿主共用白名单。路径从不属于公开命令或请求指纹。
export function validateMediaCommand(command) {
  check(
    exact(command, ["version", "requestId", "sessionId", "epoch", "baseRevision", "operation", "args"]),
    "INVALID_PARAM",
  );
  const { version, requestId, sessionId, epoch, baseRevision, operation, args } = command;
  check(
    version === 1 &&
      validId(requestId) &&
      typeof sessionId === "string" &&
      sessionId.length > 0 &&
      sessionId.length <= 128 &&
      counter(epoch) &&
      epoch > 0 &&
      counter(baseRevision) &&
      isMediaOperation(operation) &&
      exact(args, fields[operation]) &&
      counter(args.playbackVersion) &&
      counter(args.playbackVersion + 1),
    "INVALID_PARAM",
  );
  if (operation === "loadMedia") check(["demo", "file"].includes(args.source), "INVALID_PARAM");
  if (operation === "seekMedia") check(frame(args.position), "INVALID_PARAM");
  if (operation === "loopMedia") check(typeof args.loop === "boolean", "INVALID_PARAM");
  return JSON.stringify([sessionId, epoch, baseRevision, operation, ...fields[operation].map((key) => args[key])]);
}

function playback(value) {
  check(exact(value, playbackFields));
  const { version, source, state, position, duration, loop, appliedFrame, underruns, outputSuppressed, error } = value;
  check(counter(version) && counter(underruns) && [position, duration, appliedFrame].every(frame));
  check(typeof loop === "boolean" && typeof outputSuppressed === "boolean");
  check(state === "faulted" ? ["OVERLOAD", "INCOMPLETE_SESSION"].includes(error) : error === null);
  if (state === "empty") check(source === "none" && duration === "0" && position === "0" && !loop);
  else {
    check(["file", "demo"].includes(source) && ["playing", "paused", "ended", "faulted"].includes(state));
    check(duration !== "0" && BigInt(position) <= BigInt(duration));
    if (state !== "faulted") check((state === "ended") === (position === duration));
  }
  return value;
}

export function published(s) {
  const p = playback(s.playback);
  check(s.mode === (p.source === "none" ? "silence" : "playback"));
  check(frame(s.frame) && BigInt(s.frame) >= BigInt(p.appliedFrame));
  return p;
}

function authorize(s, command, signal) {
  const { sessionId, epoch, baseRevision, operation, args } = command;
  check(!signal.aborted && s.sessionId === sessionId, "PERMISSION_DENIED");
  check(s.state === "running", "DEVICE_LOST");
  check(s.mode !== "monitor" && s.playback !== undefined, "UNSUPPORTED");
  const p = published(s);
  check(s.epoch === epoch && s.revision === baseRevision && p.version === args.playbackVersion, "REVISION_CONFLICT");
  check(s.emergency === false || ["pauseMedia", "unloadMedia"].includes(operation), "PERMISSION_DENIED");
  if (["loadMedia", "unloadMedia", "seekMedia"].includes(operation)) check(s.recording === "off", "REVISION_CONFLICT");
  switch (operation) {
    case "pauseMedia":
      check(p.state === "playing", "REVISION_CONFLICT");
      break;
    case "playMedia":
      check(["paused", "ended"].includes(p.state), "REVISION_CONFLICT");
      break;
    case "seekMedia":
      check(["playing", "paused", "ended", "faulted"].includes(p.state), "REVISION_CONFLICT");
      check(BigInt(args.position) < BigInt(p.duration), "INVALID_PARAM");
      break;
    case "loopMedia":
      check(["playing", "paused"].includes(p.state), "REVISION_CONFLICT");
      break;
    case "unloadMedia":
      check(p.state !== "empty", "REVISION_CONFLICT");
  }
  return p;
}

function localPath(path) {
  return (
    typeof path === "string" &&
    /^[A-Za-z]:[\\/][^:\x00-\x1f<>"|?*]+$/.test(path) &&
    /\.(wav|mp3|m4a|mp4|aac|flac)$/i.test(win32.extname(path)) &&
    !path
      .slice(3)
      .split(/[\\/]/)
      .some((part) => !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))
  );
}

async function checkedPath(path, demo, signal) {
  check(localPath(path), "PERMISSION_DENIED");
  try {
    // 拒绝符号链接和经目录联接重定向的选择，解析结果也必须是本机盘符。
    const resolved = await realpath(path);
    check(localPath(resolved) && win32.relative(path, resolved) === "" && (await lstat(path)).isFile());
    if (demo) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(resolved, { signal })) hash.update(chunk);
      check(hash.digest("hex") === DEMO_SHA256);
    }
    return resolved;
  } catch {
    throw Error(signal.aborted || !demo ? "PERMISSION_DENIED" : "INCOMPLETE_SESSION");
  }
}

async function selectFile(choose, signal) {
  check(typeof choose === "function", "UNSUPPORTED");
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.resolve(null);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([choose(signal), cancelled.promise]);
  } catch {
    throw Error("PERMISSION_DENIED");
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function checkBoundary(command, previous, next) {
  const { operation, args } = command;
  check(next.version === args.playbackVersion + 1);
  check(next.underruns >= previous.underruns && next.outputSuppressed === previous.outputSuppressed);
  if (operation === "unloadMedia") return check(next.state === "empty");
  if (operation === "loadMedia") {
    return check(next.source === args.source && next.state === "playing" && next.position === "0" && !next.loop);
  }
  check(next.source === previous.source && next.duration === previous.duration);
  check(next.loop === (operation === "loopMedia" ? args.loop : previous.loop));
  if (operation === "seekMedia") {
    check(next.state === (previous.state === "playing" ? "playing" : "paused") && next.position === args.position);
  } else if (operation === "playMedia") {
    check(next.state === "playing" && next.position === (previous.state === "ended" ? "0" : previous.position));
  } else {
    check(next.state === (operation === "pauseMedia" ? "paused" : previous.state));
    if (previous.state === "paused") check(next.position === previous.position);
    else if (!previous.loop) check(BigInt(next.position) >= BigInt(previous.position));
  }
}

function applied(result, command, before, current) {
  check(exact(result, ["status", "requestId", "epoch", "revision", "appliedFrame", "effectiveValues"]));
  check(
    result.status === "applied" &&
      result.requestId === command.requestId &&
      result.epoch === command.epoch &&
      result.revision === command.baseRevision &&
      exact(result.effectiveValues, ["playback"]),
  );
  const next = playback(result.effectiveValues.playback);
  check(next.appliedFrame === result.appliedFrame && BigInt(result.appliedFrame) >= BigInt(before.frame));
  checkBoundary(command, before.playback, next);
  check(
    current.sessionId === command.sessionId &&
      current.epoch === command.epoch &&
      current.revision === command.baseRevision &&
      current.state === "running",
  );
  const live = published(current);
  // 回执冻结生效边界。收到时心跳可已推进、循环回绕或自然到达 EOF。
  check(
    ["version", "source", "duration", "loop", "appliedFrame", "outputSuppressed"].every(
      (key) => next[key] === live[key],
    ),
  );
  check(live.underruns >= next.underruns);
  if (next.state === "playing") {
    check(live.state === "playing" || (!next.loop && live.state === "ended"));
    check(next.loop || BigInt(live.position) >= BigInt(next.position));
  } else check(live.state === next.state && live.position === next.position);
  return structuredClone(result);
}

export function mediaGate({ demoPath, choose, snapshot, prepare, abortPrepare, discard, send }) {
  const requests = new Map();
  const otherIds = new Set();
  const recent = [];
  let pending;

  function other(id) {
    if (!validId(id)) return;
    check(!requests.has(id), "INVALID_PARAM");
    if (otherIds.size >= 1024 && !otherIds.has(id)) otherIds.delete(otherIds.values().next().value);
    otherIds.add(id);
  }

  async function media(command, signal, source) {
    check(source === "web" && signal instanceof AbortSignal && !signal.aborted, "PERMISSION_DENIED");
    const identity = validateMediaCommand(command);
    const copy = structuredClone(command);
    const { requestId, operation, args } = copy;
    const initial = structuredClone(snapshot());
    check(initial.sessionId === copy.sessionId, "PERMISSION_DENIED");
    check(!otherIds.has(requestId), "INVALID_PARAM");
    const entry = requests.get(requestId);
    if (entry) {
      check(entry.identity === identity, "INVALID_PARAM");
      check(entry.receipt, "REVISION_CONFLICT");
      return structuredClone(entry.receipt);
    }
    const start = authorize(initial, copy, signal);
    check(!pending, "DEVICE_BUSY");
    // 单个原生准备槽串行使用，另限制短时连续操作。已完成的幂等重读不消耗配额。
    const now = performance.now();
    while (recent.length && recent[0] <= now - 1000) recent.shift();
    check(recent.length < 64, "OVERLOAD");
    recent.push(now);
    if (requests.size >= 1024) requests.delete(requests.keys().next().value);
    const request = { identity };
    requests.set(requestId, request);
    pending = new AbortController();
    let preparing = false;
    try {
      const scope = AbortSignal.any([signal, pending.signal]);
      let path;
      if (operation === "loadMedia") {
        const demo = args.source === "demo";
        if (demo) check(demoPath, "UNSUPPORTED");
        const selected = demo ? demoPath : await selectFile(choose, scope);
        check(!scope.aborted, "PERMISSION_DENIED");
        path = await checkedPath(selected, demo, scope);
      }
      if (path || operation === "seekMedia" || (operation === "playMedia" && start.state === "ended")) {
        authorize(snapshot(), copy, scope);
        check(typeof prepare === "function" && typeof discard === "function", "UNSUPPORTED");
        preparing = true;
        const abort = () => abortPrepare?.(requestId);
        scope.addEventListener("abort", abort, { once: true });
        let result;
        try {
          result = await prepare(structuredClone(copy), path);
        } finally {
          scope.removeEventListener("abort", abort);
        }
        check(!scope.aborted, "PERMISSION_DENIED");
        check(exact(result, ["status", "requestId"]) && result.status === "prepared" && result.requestId === requestId);
      }
      const before = structuredClone(snapshot());
      authorize(before, copy, scope);
      const result = await send(structuredClone(copy));
      check(!scope.aborted, "PERMISSION_DENIED");
      request.receipt = applied(result, copy, before, snapshot());
      preparing = false;
      return structuredClone(request.receipt);
    } finally {
      // 准备结束后再丢弃，避免迟到的准备结果重新占用原生槽位。
      try {
        if (preparing) await discard(requestId);
      } finally {
        pending = undefined;
      }
    }
  }

  return { media, cancel: () => pending?.abort(), other };
}
