import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { mediaGate } from "../../scripts/live/native-media.mjs";

const demoPath = resolve("public/samples/audiolens-promo.mp4");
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
const playing = { ...empty, source: "demo", state: "playing", position: "23", duration: "100" };
const paused = { ...playing, state: "paused" };
const ended = { ...playing, state: "ended", position: "100" };
const signal = new AbortController().signal;

function command(operation, args = {}, requestId = "media-1") {
  return {
    version: 1,
    requestId,
    sessionId: "s1",
    epoch: 2,
    baseRevision: 3,
    operation,
    args: { playbackVersion: 0, ...args },
  };
}
const pause = command("pauseMedia");
const seek = command("seekMedia", { position: "42" });
const file = command("loadMedia", { source: "file" });
const demo = command("loadMedia", { source: "demo" });

// 模拟 Rust 先发布事件、后返回生效边界。故意复用可变快照来检查克隆隔离。
function fixture(t, from = playing, boundary = paused, overrides = {}) {
  const state = {
    state: "running",
    sessionId: "s1",
    epoch: 2,
    revision: 3,
    frame: "9007199254740993",
    recording: "off",
    emergency: false,
    mode: from.source === "none" ? "silence" : "playback",
    playback: { ...from },
  };
  const prepare = t.mock.fn(async ({ requestId }) => ({ status: "prepared", requestId }));
  const discard = t.mock.fn(async () => {});
  const choose = t.mock.fn(async () => demoPath);
  const send = t.mock.fn(async ({ requestId }) => {
    const appliedFrame = "9007199254740999";
    const playback = { ...boundary, version: 1, appliedFrame };
    state.mode = playback.source === "none" ? "silence" : "playback";
    Object.assign(state.playback, playback);
    state.frame = appliedFrame;
    return { status: "applied", requestId, epoch: 2, revision: 3, appliedFrame, effectiveValues: { playback } };
  });
  const hooks = { demoPath, choose, snapshot: () => state, prepare, discard, send, ...overrides };
  const gate = mediaGate(hooks);
  const run = (cmd, source = "web", scope = signal) => gate.media(cmd, scope, source);
  return { ...gate, run, hooks, state, prepare, discard, choose, send };
}

test("六种操作按源状态提交，只有加载对宿主传入本地路径", async (t) => {
  for (const [from, cmd, next, prepared] of [
    [empty, demo, { ...playing, position: "0" }, true],
    [{ ...playing, loop: true }, file, { ...playing, source: "file", position: "0" }, true],
    [playing, pause, { ...paused, position: "25" }, false],
    [paused, command("playMedia"), playing, false],
    [ended, command("playMedia"), { ...playing, position: "0" }, true],
    [playing, seek, { ...playing, position: "42" }, true],
    [paused, seek, { ...paused, position: "42" }, true],
    [ended, seek, { ...paused, position: "42" }, true],
    [paused, command("loopMedia", { loop: true }), { ...paused, loop: true }, false],
    [playing, command("loopMedia", { loop: false }), playing, false],
    [{ ...playing, state: "faulted", error: "OVERLOAD" }, command("unloadMedia"), empty, false],
  ]) {
    const f = fixture(t, from, next);
    const result = await f.run(cmd);
    assert.deepEqual(result.effectiveValues.playback, f.state.playback);
    assert.equal(f.choose.mock.callCount(), Number(cmd === file));
    assert.equal(f.prepare.mock.callCount(), Number(prepared));
    if (prepared)
      assert.deepEqual(f.prepare.mock.calls[0].arguments, [cmd, cmd.operation === "loadMedia" ? demoPath : undefined]);
    assert.deepEqual(f.send.mock.calls[0].arguments, [cmd]);
    assert.equal(f.discard.mock.callCount(), 0);
  }
});

test("拒绝非网页、未知字段、非法版本与非规范 u64，不触发宿主", async (t) => {
  const f = fixture(t);
  for (const source of ["pipe", "R", "remote", "Web", null])
    await assert.rejects(f.run(file, source), /PERMISSION_DENIED/);
  await assert.rejects(f.media(file, signal), /PERMISSION_DENIED/);
  for (const cmd of [
    { ...file, path: demoPath },
    { ...pause, source: "web" },
    { ...pause, args: {} },
    { ...pause, epoch: 0 },
    { ...pause, version: 2 },
    { ...pause, requestId: "!" },
    { ...pause, baseRevision: -1 },
    command("toString"),
    command("loadMedia", { source: "http" }),
    command("loopMedia", { loop: 1 }),
    command("loadMedia", { source: "file", path: demoPath }),
    command("pauseMedia", { loop: true }),
    ...[null, -1, 0.5, "0", Number.MAX_SAFE_INTEGER].map((playbackVersion) =>
      command("pauseMedia", { playbackVersion }),
    ),
    ...[0, "-1", "00", "1e2", "100", "18446744073709551616"].map((position) => command("seekMedia", { position })),
  ])
    await assert.rejects(f.run(cmd), /INVALID_PARAM/);
  assert.equal(f.choose.mock.callCount() + f.send.mock.callCount() + f.prepare.mock.callCount(), 0);
});

test("授权绑定会话、运行状态、版本和录音状态；紧急时只允许暂停和卸载", async (t) => {
  for (const [patch, error] of [
    [{ sessionId: "other" }, /PERMISSION_DENIED/],
    [{ state: "idle" }, /DEVICE_LOST/],
    [{ mode: "monitor" }, /UNSUPPORTED/],
    [{ playback: undefined }, /UNSUPPORTED/],
    [{ epoch: 3 }, /REVISION_CONFLICT/],
    [{ revision: 4 }, /REVISION_CONFLICT/],
    [{ playback: { ...playing, version: 1 } }, /REVISION_CONFLICT/],
  ]) {
    const f = fixture(t);
    Object.assign(f.state, patch);
    await assert.rejects(f.run(file), error);
    assert.equal(f.choose.mock.callCount(), 0);
  }
  for (const cmd of [file, seek, command("unloadMedia")]) {
    const f = fixture(t);
    f.state.recording = "paused";
    await assert.rejects(f.run(cmd), /REVISION_CONFLICT/);
  }
  for (const cmd of [file, seek, command("playMedia"), command("loopMedia", { loop: true })]) {
    const f = fixture(t, paused);
    f.state.emergency = true;
    await assert.rejects(f.run(cmd), /PERMISSION_DENIED/);
  }
  for (const [cmd, next] of [
    [pause, paused],
    [command("unloadMedia"), empty],
  ]) {
    const f = fixture(t, playing, next);
    f.state.emergency = true;
    assert.equal((await f.run(cmd)).status, "applied");
  }
  for (const [from, cmd] of [
    [paused, pause],
    [playing, command("playMedia")],
    [empty, command("unloadMedia")],
    [ended, command("loopMedia", { loop: true })],
    [empty, seek],
  ]) {
    await assert.rejects(fixture(t, from).run(cmd), /REVISION_CONFLICT/);
  }
});

test("选择只接受本机普通文件，演示源必须匹配原片指纹", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "audiolens-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = join(dir, "changed.mp4");
  await writeFile(fake, "not the demo");
  await assert.rejects(fixture(t, empty, playing, { demoPath: fake }).run(demo), /INCOMPLETE_SESSION/);
  for (const path of [
    null,
    "test.wav",
    "C:relative.wav",
    "\\\\host\\share\\file.wav",
    "C:\\test:stream.wav",
    "\\\\?\\C:\\file.mp3",
    join(dir, "missing.aac"),
    dir,
    resolve("package.json"),
  ]) {
    const f = fixture(t, empty, playing, { choose: async () => path });
    await assert.rejects(f.run(file), /PERMISSION_DENIED/);
    assert.equal(f.prepare.mock.callCount(), 0);
  }
});

test("取消文件选择立即撤销，准备中撤销等到清理完成，不发送迟到命令", async (t) => {
  const choice = Promise.withResolvers();
  const f = fixture(t);
  f.choose.mock.mockImplementation(() => choice.promise);
  const first = f.run(file);
  const scope = f.choose.mock.calls[0].arguments[0];
  await assert.rejects(f.run(file), /REVISION_CONFLICT/);
  await assert.rejects(f.run({ ...pause, requestId: "second" }), /DEVICE_BUSY/);
  f.cancel();
  assert.equal(scope.aborted, true);
  await assert.rejects(first, /PERMISSION_DENIED/);
  choice.resolve(demoPath);
  assert.equal(f.prepare.mock.callCount(), 0);
  const ready = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.prepare.mock.mockImplementation(() => ready.promise);
  f.discard.mock.mockImplementation((id) => {
    entered.resolve(id);
    return cleaned.promise;
  });
  const ctrl = new AbortController();
  const second = f.run({ ...seek, requestId: "seek" }, "web", ctrl.signal);
  ctrl.abort();
  ready.resolve({ status: "prepared", requestId: "seek" });
  assert.equal(await entered.promise, "seek");
  await assert.rejects(f.run({ ...pause, requestId: "third" }), /DEVICE_BUSY/);
  cleaned.resolve();
  await assert.rejects(second, /PERMISSION_DENIED/);
  assert.equal(f.send.mock.callCount(), 0);
});

test("准备失败、版本竞态、发送失败或发送中取消均清理一次", async (t) => {
  for (const reason of ["bad", "throw", "version", "send", "cancel"]) {
    const f = fixture(t);
    f.prepare.mock.mockImplementation(async ({ requestId }) => {
      if (reason === "bad") return { status: "prepared", requestId, extra: true };
      if (reason === "throw") throw Error("OVERLOAD");
      if (reason === "version") f.state.playback.version++;
      return { status: "prepared", requestId };
    });
    f.send.mock.mockImplementation(async () => {
      if (reason === "cancel") f.cancel();
      else throw Error("DEVICE_LOST");
    });
    await assert.rejects(f.run(seek), /INCOMPLETE_SESSION|OVERLOAD|REVISION_CONFLICT|DEVICE_LOST|PERMISSION_DENIED/);
    assert.equal(f.send.mock.callCount(), Number(["send", "cancel"].includes(reason)));
    assert.deepEqual(
      f.discard.mock.calls.map((call) => call.arguments),
      [[seek.requestId]],
    );
  }
});

test("幂等返回独立副本，播放可推进或到达 EOF，其他通道不能复用 ID", async (t) => {
  for (const live of [{ ...playing, position: "55" }, ended]) {
    const f = fixture(t, playing, { ...playing, position: "42" });
    const gate = mediaGate({
      ...f.hooks,
      send: async (cmd) => {
        const result = await f.send(cmd);
        Object.assign(f.state.playback, { position: live.position, state: live.state });
        f.state.frame = "9007199254741099";
        return result;
      },
    });
    const cmd = structuredClone(seek);
    const pending = gate.media(cmd, signal, "web");
    cmd.args.position = "8";
    const first = await pending;
    assert.equal(first.effectiveValues.playback.position, "42");
    first.effectiveValues.playback.position = "9";
    assert.equal((await gate.media(seek, signal, "web")).effectiveValues.playback.position, "42");
    assert.equal(f.send.mock.callCount(), 1);
    assert.throws(() => gate.other(seek.requestId), /INVALID_PARAM/);
    await assert.rejects(gate.media(pause, signal, "web"), /INVALID_PARAM/);
    gate.other("param");
    await assert.rejects(gate.media({ ...pause, requestId: "param" }, signal, "web"), /INVALID_PARAM/);
  }
});

test("不接受畸形播放快照、错误生效边界、未发布或不匹配的事件", async (t) => {
  for (const patch of [
    { extra: 0 },
    { outputSuppressed: 0 },
    { underruns: -1 },
    { error: "INVALID_PARAM" },
    { duration: "00" },
    { position: "101" },
    { source: "none" },
    { appliedFrame: 1 },
  ]) {
    await assert.rejects(fixture(t, { ...playing, ...patch }).run(pause), /INCOMPLETE_SESSION/);
  }
  for (const mutate of [
    (r) => {
      r.extra = true;
    },
    (r) => {
      r.status = "accepted";
    },
    (r) => {
      r.revision++;
    },
    (r) => {
      r.effectiveValues.playback.version++;
    },
    (r) => {
      r.effectiveValues.playback.position = "41";
    },
    (r) => {
      r.effectiveValues.playback.path = demoPath;
    },
    (r) => {
      r.appliedFrame = "2";
    },
    (r) => {
      r.effectiveValues.playback.outputSuppressed = true;
    },
    (_, s) => {
      s.playback.version = 0;
    },
    (_, s) => {
      s.playback.position = "40";
    },
    (_, s) => {
      s.epoch++;
    },
  ]) {
    const f = fixture(t, playing, { ...playing, position: "42" });
    const gate = mediaGate({
      ...f.hooks,
      send: async (cmd) => {
        const result = await f.send(cmd);
        mutate(result, f.state);
        return result;
      },
    });
    await assert.rejects(gate.media(seek, signal, "web"), /INCOMPLETE_SESSION/);
    assert.equal(f.discard.mock.callCount(), 1);
  }
});

test("连续失败同样占用配额，一秒后恢复", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const f = fixture(t);
  f.send.mock.mockImplementation(async () => {
    throw Error("DEVICE_LOST");
  });
  for (let i = 0; i < 64; i++) {
    await assert.rejects(f.run({ ...pause, requestId: `burst-${i}` }), /DEVICE_LOST/);
  }
  await assert.rejects(f.run(pause), /OVERLOAD/);
  assert.equal(f.send.mock.callCount(), 64);
  now = 1000;
  await assert.rejects(f.run(pause), /DEVICE_LOST/);
});

test("长帧号反复暂停和续播，模拟输出受抑制时仍沿用暂停边界", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const f = fixture(t, { ...playing, duration: "18446744073709551615", outputSuppressed: true });
  const { state } = f;
  const p = state.playback;
  p.position = "9007199254740993";
  f.send.mock.mockImplementation(async ({ operation, requestId }) => {
    const appliedFrame = (BigInt(state.frame) + 480n).toString();
    state.frame = appliedFrame;
    p.appliedFrame = appliedFrame;
    p.version++;
    p.state = operation === "pauseMedia" ? "paused" : "playing";
    return { status: "applied", requestId, epoch: 2, revision: 3, appliedFrame, effectiveValues: { playback: p } };
  });
  for (let i = 0; i < 180; i++) {
    const position = (BigInt(p.position) + 1440000n).toString();
    p.position = position;
    state.frame = (BigInt(state.frame) + 1440000n).toString();
    const frozen = await f.run(command("pauseMedia", { playbackVersion: p.version }, `pause-${i}`));
    state.frame = (BigInt(state.frame) + 480000n).toString();
    now += 10000;
    const resumed = await f.run(command("playMedia", { playbackVersion: p.version }, `play-${i}`));
    assert.equal(frozen.effectiveValues.playback.state, "paused");
    assert.equal(frozen.effectiveValues.playback.position, position);
    assert.equal(resumed.effectiveValues.playback.position, position);
    now += 50000;
  }
  assert.equal(f.prepare.mock.callCount(), 0);
});
