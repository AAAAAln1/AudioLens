import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { PublishedSession } from "../../scripts/live/native-bridge.mjs";
import { mediaLink } from "../../scripts/live/native-media-link.mjs";
import { recordingGate } from "../../scripts/live/native-recording.mjs";

const empty = {
  version: 0,
  source: "none",
  state: "empty",
  position: "0",
  duration: "0",
  loop: false,
  appliedFrame: "0",
  underruns: 0,
  outputSuppressed: false,
  error: null,
};
const initial = {
  sessionId: "s1",
  epoch: 2,
  revision: 0,
  state: "running",
  mode: "silence",
  emergency: false,
  frame: "9007199254740992",
  callbacks: 1,
  rate: 48000,
  periodFrames: 480,
  bufferFrames: 960,
  inputId: null,
  outputId: "a".repeat(64),
  channelId: "main",
  params: { "input.gainDb": 0 },
  recording: "off",
  canRecord: true,
  recordingVersion: 0,
  recordingInfo: null,
};
const playing = {
  ...empty,
  version: 1,
  source: "demo",
  state: "playing",
  duration: "100",
  appliedFrame: "9007199254740993",
};
const eof = { state: "ended", position: "100" };
const invalid = { message: "INCOMPLETE_SESSION" };

function packet(session, patch) {
  const s = session.snapshot();
  const playback = { ...s.playback, ...patch };
  const active = playback.source !== "none";
  return {
    ...s,
    frame: String(BigInt(s.frame) + 480n),
    callbacks: s.callbacks + 1,
    mode: active ? "playback" : "silence",
    levels: active ? null : undefined,
    playback,
  };
}

function start() {
  const session = new PublishedSession({ ...initial, playback: empty });
  session.refresh(packet(session, playing), "playback");
  return session;
}

function control(session, patch) {
  const { frame, playback } = session.snapshot();
  const next = packet(session, { ...patch, version: playback.version + 1, appliedFrame: frame });
  session.refresh(next, "playback");
  return next.playback;
}

function rejectUpdate(session, next, event = false) {
  const before = session.snapshot();
  const events = [];
  const off = session.subscribe(before.sequence, (e) => events.push(e));
  assert.throws(() => session.refresh(next, event), invalid, JSON.stringify(next.playback));
  off();
  assert.deepEqual(session.snapshot(), before);
  assert.deepEqual(events, []);
}

function command(operation, args) {
  return { version: 1, requestId: operation, sessionId: "s1", epoch: 2, baseRevision: 0, operation, args };
}

test("初始播放槽只能为空且版本、生效帧和欠载计数归零", () => {
  for (const patch of [{ version: 1 }, { appliedFrame: "1" }, { underruns: 1 }, { path: "private.wav" }]) {
    assert.throws(() => new PublishedSession({ ...initial, playback: { ...empty, ...patch } }), invalid);
  }
});

for (const event of [false, "playback"]) {
  test(`${event || "心跳"} 同版本不能改源、注入字段、改写生效帧或输出策略`, () => {
    const session = start();
    // 事件用合法的自然结束作基线，避免普通 playing 事件本身就会被拒绝。
    const baseline = event ? eof : { position: "10" };
    for (const patch of [
      { source: "file" },
      { path: "private.wav" },
      { duration: "101", ...(event && { position: "101" }) },
      { appliedFrame: "9007199254740992" },
      { appliedFrame: "9007199254740994" },
      { appliedFrame: 42 },
      { outputSuppressed: true },
    ]) {
      rejectUpdate(session, packet(session, { ...baseline, ...patch }), event);
    }
    session.refresh(packet(session, baseline), event);
    assert.deepEqual(session.snapshot().playback, { ...playing, ...baseline });
  });
}

test("控制版本必须连续且只由事件推进，生效帧位于上次快照与本次帧之间", () => {
  const session = start();
  const { frame } = session.snapshot();
  const pause = { state: "paused", version: 2, appliedFrame: frame };
  rejectUpdate(session, packet(session, pause));
  rejectUpdate(session, packet(session, pause), true);
  for (const version of [-1, 0, 1, 1.5, 3, "2", Number.MAX_SAFE_INTEGER + 1]) {
    rejectUpdate(session, packet(session, { ...pause, version }), "playback");
  }
  const future = String(BigInt(packet(session, pause).frame) + 1n);
  for (const appliedFrame of ["0", String(BigInt(frame) - 1n), future, "01", "18446744073709551616"]) {
    rejectUpdate(session, packet(session, { ...pause, appliedFrame }), "playback");
  }
  session.refresh(packet(session, pause), "playback");
  assert.deepEqual(session.snapshot().playback, { ...playing, ...pause });
});

test("心跳只推进播放位置，循环可回绕，关闭循环后仅独立事件能发布 EOF", () => {
  const session = start();
  const events = [];
  session.subscribe(1, (e) => events.push(e));
  const next = packet(session, { position: "98" });
  session.refresh(next);
  next.playback.position = "0";
  assert.equal(session.snapshot().playback.position, "98");
  for (const patch of [{ position: "97" }, { position: "101" }, { loop: true }, { underruns: 1 }, eof]) {
    rejectUpdate(session, packet(session, patch));
  }
  const loop = control(session, { loop: true });
  session.refresh(packet(session, { position: "2" }));
  assert.deepEqual(session.snapshot().playback, { ...loop, position: "2" });
  rejectUpdate(session, packet(session, eof), "playback");
  control(session, { loop: false });
  const end = packet(session, eof);
  session.refresh(end, "playback");
  assert.deepEqual(session.snapshot().playback, end.playback);
  rejectUpdate(session, packet(session, eof), "playback");
  const resumed = control(session, { state: "playing", position: "0" });
  assert.deepEqual(session.snapshot().playback, resumed);
  assert.deepEqual(
    events.map((e) => e.sequence),
    [2, 3, 4, 5, 6],
  );
  assert.deepEqual(events[0].payload.playback, playing);
  assert.deepEqual(events[1].payload.playback, loop);
  assert.deepEqual(events[3], {
    sequence: 5,
    epoch: 2,
    revision: 0,
    frame: end.frame,
    kind: "playback",
    payload: { mode: "playback", playback: end.playback },
  });
  assert.ok(Object.isFrozen(events[3].payload.playback));
  const replay = [];
  session.subscribe(4, (e) => replay.push(e));
  assert.deepEqual(replay, events.slice(3));
});

test("暂停冻结位置，恢复后可推进，卸载回到数字静音并清除电平", () => {
  const session = start();
  const pause = control(session, { state: "paused", position: "10" });
  session.refresh(packet(session, {}));
  assert.deepEqual(session.snapshot().playback, pause);
  rejectUpdate(session, packet(session, { position: "11" }));
  rejectUpdate(session, packet(session, { state: "playing" }));
  control(session, { state: "playing" });
  session.refresh(packet(session, { position: "11" }));
  assert.equal(session.snapshot().playback.position, "11");
  const unloaded = control(session, empty);
  const s = session.snapshot();
  assert.equal(s.mode, "silence");
  assert.equal(s.inputId, null);
  assert.equal(Object.hasOwn(s, "levels"), false);
  assert.deepEqual(s.playback, { ...empty, version: 4, appliedFrame: unloaded.appliedFrame });
  control(session, { ...playing, source: "file" });
  assert.equal(session.snapshot().mode, "playback");
  assert.equal(session.snapshot().playback.source, "file");
});

test("紧急静音不能由心跳解除，允许暂停和卸载，拒绝恢复播放", async () => {
  const session = start();
  const result = { status: "applied", emergency: true, revision: 0, epoch: 2, appliedFrame: session.snapshot().frame };
  session.mute(result);
  session.mute(result);
  assert.equal(session.snapshot().sequence, 3);
  assert.equal(session.snapshot().emergency, true);
  rejectUpdate(session, { ...packet(session, {}), emergency: false });
  control(session, { state: "paused" });
  rejectUpdate(
    session,
    packet(session, { version: 3, state: "playing", appliedFrame: session.snapshot().frame }),
    "playback",
  );
  const rpc = async (op, { command: cmd }) => {
    assert.equal(op, "media");
    assert.equal(cmd.operation, "unloadMedia");
    const playback = control(session, empty);
    return { ...result, requestId: cmd.requestId, appliedFrame: playback.appliedFrame, effectiveValues: { playback } };
  };
  const link = mediaLink(
    {},
    null,
    () => session.snapshot(),
    async (...args) => {
      const receipt = await rpc(...args);
      delete receipt.emergency;
      return receipt;
    },
  );
  const run = (op) => link.media(command(op, { playbackVersion: 2 }), new AbortController().signal, "web");
  await assert.rejects(run("playMedia"), { message: "PERMISSION_DENIED" });
  await run("unloadMedia");
  assert.equal(session.snapshot().emergency, true);
  assert.equal(session.snapshot().mode, "silence");
});

for (const mode of ["silence", "monitor"]) {
  test(`既有 ${mode} 会话可刷新且不能注入播放槽`, async (t) => {
    const monitor = {
      inputId: "b".repeat(64),
      inputRate: 48000,
      inputChannels: 1,
      inputPeriodFrames: 480,
      levels: null,
    };
    const state = { ...initial, mode, ...(mode === "monitor" && monitor) };
    const session = new PublishedSession(state);
    session.refresh({ ...state, frame: "9007199254740993", callbacks: 2 });
    assert.equal(session.snapshot().callbacks, 2);
    assert.equal(session.snapshot().mode, mode);
    assert.equal(session.snapshot().playback, undefined);
    for (const event of [false, "playback"]) rejectUpdate(session, { ...session.snapshot(), playback: empty }, event);
    const rpc = t.mock.fn();
    const link = mediaLink({}, null, () => session.snapshot(), rpc);
    const cmd = command("loadMedia", { playbackVersion: 0, source: "file" });
    await assert.rejects(link.media(cmd, new AbortController().signal, "web"), { message: "UNSUPPORTED" });
    assert.equal(rpc.mock.callCount(), 0);
  });
}

for (const disconnect of ["client", "host"]) {
  test(`WAV 预读时 ${disconnect} 断开立即取消，迟到的 prepared 必须清理且不得提交`, async () => {
    const session = start();
    const before = session.snapshot();
    const path = resolve("tests/fixtures/input/sine-1k.wav");
    const cmd = command("loadMedia", { playbackVersion: 1, source: "file" });
    const client = new AbortController();
    const entered = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const calls = [];
    const rpc = async (op, fields) => {
      calls.push([op, fields]);
      if (op === "prepareMedia") {
        entered.resolve();
        return ready.promise;
      }
    };
    const link = mediaLink({ choose: async () => path }, null, () => session.snapshot(), rpc);
    const pending = link.media(cmd, client.signal, "web");
    await Promise.race([entered.promise, pending]);
    assert.deepEqual(calls, [["prepareMedia", { command: cmd, path }]]);
    if (disconnect === "client") client.abort();
    else link.cancel();
    const discard = ["discardMedia", { request: cmd.requestId }];
    assert.deepEqual(calls.slice(1), [discard]);
    ready.resolve({ status: "prepared", requestId: cmd.requestId });
    await assert.rejects(pending, { message: "PERMISSION_DENIED" });
    assert.deepEqual(calls.slice(1), [discard, discard]);
    assert.deepEqual(session.snapshot(), before);
  });
}

test("录音审批等待期间同模式切换媒体版本，旧审批不得触发录制", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "audiolens-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = start();
  const decision = Promise.withResolvers();
  const approve = t.mock.fn(() => decision.promise);
  const send = t.mock.fn();
  const gate = recordingGate({ dir, approve, snapshot: () => session.snapshot(), send });
  const cmd = command("startRecording", { recordingVersion: 0, challenge: "ABCDEF12" });
  const pending = gate.record(cmd, new AbortController().signal, "web");
  assert.equal(approve.mock.callCount(), 1);
  assert.deepEqual(approve.mock.calls[0].arguments[0], {
    action: "startRecording",
    challenge: "ABCDEF12",
    mode: "playback",
    source: "web",
    dir,
  });
  control(session, { source: "file" });
  const switched = session.snapshot();
  assert.equal(switched.mode, "playback");
  assert.equal(switched.playback.version, 2);
  decision.resolve(true);
  await assert.rejects(pending, { message: "REVISION_CONFLICT" });
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(session.snapshot(), switched);
});
