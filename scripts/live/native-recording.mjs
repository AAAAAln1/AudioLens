import { randomBytes } from "node:crypto";
import { mkdir, realpath, statfs } from "node:fs/promises";
import path from "node:path";

export const frame = (v) => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 0xffffffffffffffffn;
const counter = (v) => Number.isSafeInteger(v) && v >= 0;
const take = (id) => typeof id === "string" && /^take-[0-9a-f]{32}$/.test(id);
const version = (s) => s.recordingVersion ?? 0;
const allowed = {
  startRecording: ["off", "active"],
  pauseRecording: ["active", "paused"],
  resumeRecording: ["paused", "active"],
  stopRecording: ["active", "off"],
};
const needsApproval = (operation) => operation === "startRecording" || operation === "resumeRecording";
function requireValue(ok, code = "INCOMPLETE_SESSION") {
  if (!ok) throw Error(code);
}
function exact(obj, fields) {
  return (
    obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    Object.keys(obj).length === fields.length &&
    fields.every((k) => Object.hasOwn(obj, k))
  );
}

// 只有原生主动发出的录制事件才可以切换状态。普通心跳仅推进水位与已录帧数。
export function recordingUpdate(previous, current, event) {
  const { recording, recordingInfo: info, recordingVersion: rev, canRecord } = current;
  if (canRecord === undefined && rev === undefined && info === undefined) {
    requireValue(!event && !previous?.canRecord && recording === "off" && previous?.recordingVersion === undefined);
    return;
  }
  requireValue(
    typeof canRecord === "boolean" &&
      counter(rev) &&
      ["off", "arming", "active", "paused", "finalizing", "recoverable"].includes(recording),
  );
  if (!previous) requireValue(!event && rev === 0 && recording === "off" && info === null);
  if (previous) {
    requireValue(previous.canRecord === canRecord);
    const prior = previous.recording;
    if (prior === recording) {
      const last = previous.recordingInfo;
      requireValue(rev === version(previous) && Boolean(last) === Boolean(info));
      if (last && info) {
        requireValue(
          last.appliedFrame === info.appliedFrame &&
            last.capacityFrames === info.capacityFrames &&
            last.failure === info.failure,
        );
        if (prior !== "active") requireValue(last.frames === info.frames);
      }
    } else {
      requireValue(event && canRecord);
      const change = `${prior}:${recording}`;
      if (["off:arming", "active:finalizing", "paused:finalizing"].includes(change))
        requireValue(rev === version(previous));
      else
        requireValue(
          rev === version(previous) + 1 &&
            (["arming:active", "active:paused", "paused:active", "finalizing:off"].includes(change) ||
              (recording === "recoverable" && prior !== "off")),
        );
    }
  }
  if (info === null) requireValue(recording === "off" && rev === 0);
  else {
    requireValue(
      canRecord &&
        exact(info, [
          "id",
          "frames",
          "startFrame",
          "appliedFrame",
          "queueFrames",
          "capacityFrames",
          "highWaterFrames",
          "failure",
        ]),
    );
    requireValue(take(info.id) && [info.frames, info.startFrame, info.appliedFrame].every(frame));
    requireValue(
      [info.queueFrames, info.capacityFrames, info.highWaterFrames].every(counter) &&
        info.capacityFrames >= 2 * current.rate &&
        info.queueFrames <= info.highWaterFrames &&
        info.highWaterFrames <= info.capacityFrames,
    );
    requireValue(
      recording === "recoverable"
        ? typeof info.failure === "string" && /^[A-Z_]{1,32}$/.test(info.failure)
        : info.failure === null,
    );
    const last = previous?.recordingInfo;
    if (last && !(previous.recording === "off" && recording === "arming")) {
      requireValue(last.id === info.id && BigInt(last.frames) <= BigInt(info.frames));
      if (previous.recording !== "arming") requireValue(last.startFrame === info.startFrame);
    }
  }
  return { recording, recordingVersion: rev, recordingInfo: info && Object.freeze({ ...info }) };
}

function validate(command, source) {
  requireValue(["web", "pipe"].includes(source), "PERMISSION_DENIED");
  requireValue(
    exact(command, ["version", "requestId", "sessionId", "epoch", "baseRevision", "operation", "args"]),
    "INVALID_PARAM",
  );
  const { version: v, requestId, sessionId, epoch, baseRevision, operation, args } = command;
  requireValue(
    v === 1 &&
      typeof requestId === "string" &&
      /^[\w-]{1,80}$/.test(requestId) &&
      typeof sessionId === "string" &&
      !!sessionId &&
      sessionId.length <= 128 &&
      counter(epoch) &&
      epoch > 0 &&
      counter(baseRevision) &&
      typeof operation === "string" &&
      Object.hasOwn(allowed, operation),
    "INVALID_PARAM",
  );
  const web = needsApproval(operation) && source === "web";
  requireValue(
    exact(args, web ? ["recordingVersion", "challenge"] : ["recordingVersion"]) &&
      counter(args.recordingVersion) &&
      counter(args.recordingVersion + 1) &&
      (!web || (typeof args.challenge === "string" && /^[A-F0-9]{8}$/.test(args.challenge))),
    "INVALID_PARAM",
  );
  return JSON.stringify([source, sessionId, epoch, baseRevision, operation, args.recordingVersion, args.challenge]);
}

function bound(s, cmd) {
  requireValue(s.sessionId === cmd.sessionId, "PERMISSION_DENIED");
  requireValue(s.state === "running", "DEVICE_LOST");
  requireValue(s.canRecord === true, "UNSUPPORTED");
  requireValue(
    s.epoch === cmd.epoch && s.revision === cmd.baseRevision && s.recordingVersion === cmd.args.recordingVersion,
    "REVISION_CONFLICT",
  );
  const from = allowed[cmd.operation][0];
  requireValue(
    s.recording === from || (cmd.operation === "stopRecording" && s.recording === "paused"),
    "REVISION_CONFLICT",
  );
  if (needsApproval(cmd.operation)) requireValue(!s.emergency, "PERMISSION_DENIED");
}

function applied(data, command, id, before, current) {
  const values = data?.effectiveValues;
  const next = allowed[command.operation][1];
  requireValue(
    exact(data, ["status", "requestId", "epoch", "revision", "recordingVersion", "appliedFrame", "effectiveValues"]) &&
      exact(values, ["recording", "takeId", "frames"]),
  );
  requireValue(
    data.status === "applied" &&
      data.requestId === command.requestId &&
      data.epoch === command.epoch &&
      data.revision === command.baseRevision &&
      data.recordingVersion === command.args.recordingVersion + 1,
  );
  requireValue(
    current.sessionId === command.sessionId &&
      current.epoch === command.epoch &&
      current.recordingVersion === data.recordingVersion &&
      current.recording === next &&
      current.recordingInfo?.id === id &&
      current.recordingInfo.appliedFrame === data.appliedFrame,
  );
  requireValue(
    values.recording === next &&
      values.takeId === id &&
      frame(data.appliedFrame) &&
      frame(values.frames) &&
      BigInt(data.appliedFrame) >= BigInt(before.frame),
  );
  const elapsed = BigInt(data.appliedFrame) - BigInt(before.recordingInfo?.appliedFrame ?? 0);
  const count =
    command.operation === "startRecording"
      ? 0n
      : before.recording === "paused"
        ? BigInt(before.recordingInfo.frames)
        : BigInt(current.recordingInfo.frames);
  requireValue(BigInt(values.frames) === count && elapsed >= 0n && BigInt(current.recordingInfo.frames) >= count);
  return Object.freeze({ ...data, effectiveValues: Object.freeze({ ...values }) });
}

async function available(dir) {
  try {
    const { bavail, bsize } = await statfs(dir, { bigint: true });
    return bavail * bsize;
  } catch {
    return null;
  }
}

// 同一终端一次只显示一个审批意图，避免网页控制授权和录音授权共用一行输入。
const waiting = new WeakSet();
export function terminalAnswer(lines, signal, timeoutMs, expected, show) {
  return new Promise((done) => {
    if (signal.aborted || lines.closed || waiting.has(lines)) return done(false);
    waiting.add(lines);
    const finish = (ok) => {
      clearTimeout(timer);
      waiting.delete(lines);
      lines.off("line", answer).off("close", cancel);
      signal.removeEventListener("abort", cancel);
      done(ok);
    };
    const cancel = () => finish(false);
    const answer = (text) => finish(text.trim().toUpperCase() === expected);
    const timer = setTimeout(cancel, timeoutMs);
    lines.once("line", answer).once("close", cancel);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      show();
    } catch {
      cancel();
    }
  });
}

export function terminalRecordApproval(lines, output, background = false) {
  return ({ action, challenge, mode, source, dir }, signal) => {
    if (
      !needsApproval(action) ||
      !/^[A-F0-9]{8}$/.test(challenge) ||
      !["silence", "monitor", "playback"].includes(mode)
    )
      return Promise.resolve(false);
    const expected = `RECORD ${challenge}`;
    return terminalAnswer(lines, signal, 90000, expected, () => {
      const origin = source === "web" ? "本机网页或桌面窗口" : "本机命令行";
      const input =
        mode === "monitor"
          ? "已授权的真实输入、处理后人声与混音"
          : mode === "playback"
            ? "本机播放的解码原声、处理后音轨与混音，不采集麦克风"
            : "仅数字静音，不打开麦克风";
      const lifetime =
        mode === "monitor" && !background
          ? "最后一个授权窗口断开后停止采集。"
          : "关闭控制窗口后仍会录制，输入 stop 停流或从托盘停止录音。";
      output.write(
        `\n${origin}申请${action === "startRecording" ? "开始" : "继续"}录音。${input}。\n保存至 ${dir}\n${lifetime}紧急静音不会停止原声录制。\n仅在本人发起并核对无误后输入 ${expected}，其他输入拒绝。\n`,
      );
    });
  };
}

export function recordingGate({ dir, approve, snapshot, send }) {
  const requests = new Map(),
    challenges = new Set(),
    parameterIds = new Set();
  let pending,
    space = null,
    lastProbe = -Infinity;
  function parameter(id) {
    if (typeof id !== "string" || !/^[\w-]{1,80}$/.test(id)) return;
    requireValue(!requests.has(id), "INVALID_PARAM");
    if (parameterIds.size >= 1024) parameterIds.delete(parameterIds.values().next().value);
    parameterIds.add(id);
  }
  function cancel() {
    pending?.abort();
  }
  function free() {
    if (dir && performance.now() - lastProbe >= 1000) {
      lastProbe = performance.now();
      void available(dir).then((n) => {
        space = n?.toString() ?? null;
      });
    }
    return space;
  }
  async function confirm(command, source, signal, before) {
    const challenge = command.args.challenge ?? randomBytes(4).toString("hex").toUpperCase();
    requireValue(!challenges.has(challenge), "PERMISSION_DENIED");
    if (challenges.size >= 1024) challenges.delete(challenges.values().next().value);
    challenges.add(challenge);
    const controller = new AbortController();
    pending = controller;
    const scope = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(90000)]);
    try {
      const intent = { action: command.operation, challenge, mode: before.mode, source, dir };
      if (before.mode === "loopback") intent.microphone = !!before.micId;
      const ok = await approve(intent, scope);
      requireValue(ok === true && !scope.aborted, "PERMISSION_DENIED");
      bound(snapshot(), command);
      try {
        await mkdir(dir, { recursive: true });
        requireValue(path.relative(dir, await realpath(dir)) === "", "PERMISSION_DENIED");
      } catch (e) {
        throw Error(e.code === "ENOSPC" ? "STORAGE_FULL" : "PERMISSION_DENIED");
      }
      const bytes = await available(dir);
      space = bytes?.toString() ?? null;
      requireValue(bytes !== null, "PERMISSION_DENIED");
      // 至少为下一次完整封段及恢复日志留出空间，不能让录音测试填满系统盘。
      requireValue(bytes >= 10n * 1024n ** 3n + BigInt(90 * 8 * 6 * before.rate), "STORAGE_FULL");
      requireValue(!scope.aborted, "PERMISSION_DENIED");
    } finally {
      if (pending === controller) pending = undefined;
    }
  }
  async function record(command, signal, source) {
    const identity = validate(command, source);
    const { requestId, sessionId, epoch, baseRevision, operation, args } = command;
    const recordingVersion = args.recordingVersion;
    const before = snapshot();
    requireValue(before.sessionId === sessionId && !signal.aborted, "PERMISSION_DENIED");
    requireValue(dir && typeof approve === "function", "UNSUPPORTED");
    const duplicate = requests.get(requestId);
    if (duplicate) {
      requireValue(duplicate.identity === identity, "INVALID_PARAM");
      if (duplicate.receipt) return duplicate.receipt;
      throw Error("REVISION_CONFLICT");
    }
    requireValue(!parameterIds.has(requestId), "INVALID_PARAM");
    bound(before, command);
    if (operation === "stopRecording") cancel();
    else requireValue(!pending, "DEVICE_BUSY");
    const entry = { identity };
    if (requests.size >= 1024) requests.delete(requests.keys().next().value);
    requests.set(requestId, entry);
    const copy = structuredClone(command);
    if (needsApproval(operation)) await confirm(copy, source, signal, before);
    const current = snapshot();
    bound(current, copy);
    if (needsApproval(operation))
      requireValue(
        before.mode === current.mode && before.playback?.version === current.playback?.version,
        "REVISION_CONFLICT",
      );
    requireValue(!signal.aborted, "PERMISSION_DENIED");
    const takeId =
      operation === "startRecording" ? `take-${randomBytes(16).toString("hex")}` : before.recordingInfo?.id;
    requireValue(take(takeId));
    const result = await send({
      version: 1,
      requestId,
      sessionId,
      epoch,
      baseRevision,
      operation,
      recordingVersion,
      takeId,
    });
    entry.receipt = applied(result, copy, takeId, current, snapshot());
    return entry.receipt;
  }
  return { record, cancel, free, parameter };
}
