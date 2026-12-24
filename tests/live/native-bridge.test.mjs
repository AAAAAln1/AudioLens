import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { lazyEngine, terminalApproval } from "../../scripts/live/native-host.mjs";
import { openNative, PublishedSession } from "../../scripts/live/native-bridge.mjs";

const initial = {
  state: "running",
  sessionId: "only",
  epoch: 1,
  mode: "silence",
  recording: "off",
  rate: 48000,
  channelId: "main",
  inputId: null,
  outputId: "anon",
  revision: 0,
  callbacks: 2,
  periodFrames: 480,
  bufferFrames: 960,
  emergency: false,
  frame: "960",
  params: { bass: 0, "input.gainDb": 0 },
};
const receipt = (revision) => ({
  requestId: `t_${revision}`,
  epoch: 1,
  revision,
  status: "applied",
  appliedFrame: String(2n ** 53n + BigInt(revision)),
  effectiveValues: { bass: revision % 2 ? 1 : -2 },
});

test("只有连续且完整的生效回执能改变快照，大帧号保持十进制精度", () => {
  const session = new PublishedSession(initial);
  const first = session.snapshot();
  for (const bad of [
    { epoch: 0 },
    { revision: 0 },
    { revision: 2 },
    { status: "accepted" },
    { requestId: "" },
    { appliedFrame: "00" },
    { appliedFrame: "18446744073709551616" },
    { effectiveValues: { bass: 12.1 } },
    { effectiveValues: { bass: 2, alien: 1 } },
    { effectiveValues: { bass: 0.05 } },
  ]) {
    assert.throws(() => session.applied({ ...receipt(1), ...bad }), /INCOMPLETE_SESSION/);
    assert.deepEqual(session.snapshot(), first);
  }
  const event = receipt(1);
  session.applied(event);
  event.effectiveValues.bass = 9;
  session.snapshot().params.bass = 8;
  assert.equal(session.snapshot().frame, "9007199254740993");
  assert.equal(session.snapshot().params.bass, 1);
  assert.equal(session.snapshot().sequence, 2);
  assert.throws(() => session.applied(receipt(1)));
  assert.throws(() => session.applied({ ...receipt(2), appliedFrame: "9007199254740992" }));
  session.applied(receipt(2));
  assert.equal(session.snapshot().frame, "9007199254740994");
});

test("256 条有界事件补发，过期或超前序号回退到实际快照", () => {
  const session = new PublishedSession(initial);
  const read = (after) => {
    const list = [];
    session.subscribe(after, (event) => list.push(event))();
    return list;
  };
  assert.deepEqual(
    read(0).map((e) => e.kind),
    ["snapshot"],
  );
  for (let i = 1; i <= 257; i++) session.applied(receipt(i));
  assert.deepEqual(
    read(1).map((e) => e.payload),
    [session.snapshot()],
  );
  assert.deepEqual(
    read(400).map((e) => e.payload),
    [session.snapshot()],
  );
  assert.deepEqual(
    read(2).map((e) => e.sequence),
    Array.from({ length: 256 }, (_, i) => i + 3),
  );
  assert.equal(read(258).length, 0);
  assert.throws(() => session.subscribe(-1, () => {}), /INVALID_PARAM/);
  assert.throws(() => {
    read(257)[0].payload.effectiveValues.bass = 9;
  });
  assert.equal(read(257)[0].payload.effectiveValues.bass, 1);
});

test("异常订阅者自动移除，超出 32 个连接拒绝，取消后释放名额", (t) => {
  const session = new PublishedSession(initial);
  const bad = t.mock.fn(() => {
    throw Error("closed");
  });
  session.subscribe(1, bad);
  const healthy = t.mock.fn();
  const off = session.subscribe(1, healthy);
  const others = Array.from({ length: 30 }, () => session.subscribe(1, () => {}));
  assert.throws(() => session.subscribe(1, () => {}), /OVERLOAD/);
  session.applied(receipt(1));
  session.subscribe(2, () => {})();
  off();
  session.applied(receipt(2));
  assert.equal(healthy.mock.callCount(), 1);
  assert.equal(bad.mock.callCount(), 1);
  for (const stop of others) stop();
});

test("心跳不能偷换端点、采集状态、参数或版本，静音锁存且设备丢失单独报告", () => {
  const session = new PublishedSession(initial);
  const kinds = [];
  session.subscribe(1, (e) => kinds.push(e.kind));
  for (const bad of [
    { sessionId: "other" },
    { inputId: "x" },
    { mode: "monitor" },
    { recording: "active" },
    { rate: 44100 },
    { outputId: "other" },
    { periodFrames: 1 },
    { frame: "959" },
    { callbacks: 1 },
    { revision: 2 },
    { params: { bass: 5 } },
  ]) {
    assert.throws(() => session.refresh({ ...initial, ...bad }), /INCOMPLETE_SESSION/);
  }
  session.refresh({ ...initial, frame: "1440", callbacks: 3 });
  const muted = { status: "applied", emergency: true, epoch: 1, revision: 0, appliedFrame: "1440" };
  session.mute(muted);
  session.mute(muted);
  assert.throws(() => session.refresh({ ...session.snapshot(), emergency: false }));
  session.lost("DEVICE_LOST");
  session.lost("TIMEOUT");
  assert.equal(session.snapshot().state, "degraded");
  assert.deepEqual(kinds, ["emergency", "error"]);
  assert.throws(() => session.applied(receipt(1)));
});

test("自动接管输出设备失效切换后接受新端点但拒绝伪造输入变化", () => {
  const a = "a".repeat(64),
    b = "b".repeat(64),
    c = "c".repeat(64);
  const takeover = {
    ...initial,
    mode: "loopback",
    inputId: a,
    outputId: b,
    inputRate: 48000,
    inputChannels: 2,
    inputPeriodFrames: 480,
    outputSuppressed: false,
    takeover: true,
    micId: null,
    micGainDb: 0,
    levels: null,
  };
  const session = new PublishedSession(takeover);
  session.refresh({ ...takeover, outputId: c, frame: "1200", callbacks: 3 });
  assert.equal(session.snapshot().outputId, c);
  assert.throws(
    () => session.refresh({ ...takeover, outputId: c, inputId: "d".repeat(64), frame: "1300", callbacks: 4 }),
    /INCOMPLETE_SESSION/,
  );
});

test("正常关闭不产生设备丢失事件，启动错误不会挂起调用", async () => {
  const session = new PublishedSession(initial);
  const kinds = [];
  session.subscribe(1, (e) => kinds.push(e.kind));
  session.ended({ state: "idle", frame: "1440" });
  session.lost("DEVICE_LOST");
  assert.deepEqual(kinds, ["state"]);
  assert.throws(() => openNative({ outputId: "invalid" }), /INVALID_PARAM/);
  await assert.rejects(openNative({ exe: "audiolens-not-installed-fixture-9973.exe" }), /DEVICE_LOST/);
});

test("控制台按一次性核对码审批，超时、不同码、页面离开和终端关闭均拒绝", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lines = new EventEmitter();
  const approve = terminalApproval(lines, { write: t.mock.fn() });
  for (const action of ["match", "wrong", "cancel", "timeout", "close"]) {
    const controller = new AbortController();
    const result = approve("DEADBEEF", controller.signal);
    if (action === "match") lines.emit("line", "deadbeef");
    if (action === "wrong") lines.emit("line", "12345678");
    if (action === "cancel") controller.abort();
    if (action === "timeout") t.mock.timers.tick(90000);
    if (action === "close") lines.emit("close");
    assert.equal(await result, action === "match");
    assert.equal(lines.listenerCount("line"), 0);
    assert.equal(lines.listenerCount("close"), 0);
  }
});

test("拒绝授权不创建原生图，二次授权复用同一进程，重复退出只关流一次", async (t) => {
  const signal = new AbortController().signal;
  const child = { pid: 42, close: t.mock.fn(), snapshot: () => initial };
  const open = t.mock.fn(async () => child);
  const host = lazyEngine(open, async (code) => code === "YES");
  assert.equal(await host.approve("NO", signal), false);
  assert.equal(open.mock.callCount(), 0);
  assert.throws(() => host.engine.snapshot(), /DEVICE_LOST/);
  assert.equal(await host.approve("YES", signal), true);
  assert.equal(await host.approve("YES", signal), true);
  assert.equal(host.pid, 42);
  assert.equal(open.mock.callCount(), 1);
  await Promise.all([host.close(), host.close()]);
  assert.equal(child.close.mock.callCount(), 1);
  assert.equal(await host.approve("YES", signal), false);
});

test("开流与退出并发时由退出方独占回收，不发布已关闭进程", async (t) => {
  const ready = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const child = { pid: 41, close: t.mock.fn(), snapshot: () => initial };
  const host = lazyEngine(
    () => {
      opening.resolve();
      return ready.promise;
    },
    async () => true,
  );
  const pending = host.approve("start", new AbortController().signal);
  await opening.promise;
  const finished = host.close();
  ready.resolve(child);
  await finished;
  assert.equal(await pending, false);
  assert.equal(child.close.mock.callCount(), 1);
  assert.equal(host.pid, undefined);
});

test("批准期间原图中断，旧批准拒绝，重新告知并批准后才启动新实例", async (t) => {
  let state = "running";
  const signal = new AbortController().signal;
  const first = { pid: 42, close: t.mock.fn(), snapshot: () => ({ ...initial, state }) };
  const second = { pid: 43, close: t.mock.fn(), snapshot: () => initial };
  const open = t.mock.fn(async () => (state === "running" ? first : second));
  const notices = [];
  const host = lazyEngine(open, async (challenge, _signal, recovering) => {
    notices.push(recovering);
    if (challenge === "during") state = "degraded";
    return true;
  });
  await host.approve("first", signal);
  await assert.rejects(host.approve("during", signal), /DEVICE_LOST/);
  assert.equal(open.mock.callCount(), 1);
  await host.approve("restart", signal);
  assert.deepEqual(notices, [false, false, true]);
  assert.equal(first.close.mock.callCount(), 1);
  assert.equal(host.pid, 43);
  await host.close();
  assert.equal(second.close.mock.callCount(), 1);
});

test("多次撤销重做逐个绑定生效版本，拒绝、并发、分支写入不污染历史", () => {
  const session = new PublishedSession(initial);
  const commit = (command) => {
    assert.equal(command.baseRevision, session.snapshot().revision);
    const values = Object.fromEntries(command.args.edits.map((e) => [e.param, e.value]));
    session.applied({ ...receipt(command.baseRevision + 1), requestId: command.requestId, effectiveValues: values });
    return session.snapshot().params;
  };
  session.applied(receipt(1));
  session.applied({ ...receipt(2), effectiveValues: { bass: -2, "input.gainDb": -1 } });
  const rejected = session.undoCommand("rejected");
  assert.throws(() => session.undoCommand("late"), /REVISION_CONFLICT/);
  assert.throws(() => session.applied({ ...receipt(3), requestId: rejected.requestId }), /INCOMPLETE_SESSION/);
  assert.equal(session.snapshot().revision, 2);
  session.rejectMove(rejected.requestId);
  assert.deepEqual(commit(session.undoCommand("u1")), { bass: 1, "input.gainDb": 0 });
  assert.deepEqual(commit(session.undoCommand("u2")), initial.params);
  assert.equal(session.undoCommand("u3"), undefined);
  assert.equal(commit(session.redoCommand("r1")).bass, 1);
  assert.deepEqual(commit(session.redoCommand("r2")), { bass: -2, "input.gainDb": -1 });
  assert.equal(session.redoCommand("r3"), undefined);
  commit(session.undoCommand("u4"));
  session.applied(receipt(8));
  assert.equal(session.redoCommand("r4"), undefined);
});

test("并发显式启动只创建一张图，停止后不再发布旧 PID，退出不重复回收", async (t) => {
  const close = t.mock.fn(async () => ({ exitCode: 0, state: "idle" }));
  const open = t.mock.fn(async () => ({ pid: 55, close, snapshot: () => initial }));
  const host = lazyEngine(open, async () => true);
  await Promise.all(Array.from({ length: 20 }, () => host.openDirect()));
  assert.equal(open.mock.callCount(), 1);
  await Promise.all([host.stopEngine(), host.stopEngine()]);
  assert.equal(host.pid, undefined);
  assert.throws(() => host.engine.snapshot(), /DEVICE_LOST/);
  await host.close();
  assert.equal(close.mock.callCount(), 1);
});

test("停止会使未完成审批作废，受限输入不能通过管道直接开启", async (t) => {
  const approval = Promise.withResolvers();
  const open = t.mock.fn();
  const host = lazyEngine(open, () => approval.promise, false);
  const request = host.approve("one", new AbortController().signal);
  await assert.rejects(host.openDirect(), /APPROVAL_REQUIRED/);
  await host.stopEngine();
  approval.resolve(true);
  assert.equal(await request, false);
  assert.equal(open.mock.callCount(), 0);
  await host.close();
});
