import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autoTakeoverApproval,
  nativeLaunch,
  readEndpoints,
  windowsApproval,
} from "../../scripts/live/native-system.mjs";
import { PublishedSession } from "../../scripts/live/native-bridge.mjs";
import { lazyEngine } from "../../scripts/live/native-lazy.mjs";
import { routeCheck } from "../../scripts/live/native-route.mjs";

const inputId = "a".repeat(64),
  outputId = "b".repeat(64),
  micId = "c".repeat(64);
const route = { kind: "loopback", inputId, outputId: null, micId: null, micGainDb: 0 };
const mix = { ...route, outputId, micId, micGainDb: -3.5 };
const code = "12ABCDEF";
const signal = new AbortController().signal;
const launch = (loopback, options) => nativeLaunch("session", { confirmed: true, short: false, loopback, ...options });
const initial = {
  state: "running",
  sessionId: "session",
  epoch: 1,
  revision: 0,
  frame: "480",
  callbacks: 1,
  channelId: "main",
  recording: "off",
  rate: 48000,
  periodFrames: 480,
  bufferFrames: 960,
  emergency: false,
  params: { bass: 0 },
  mode: "loopback",
  inputId,
  inputRate: 48000,
  inputChannels: 2,
  inputPeriodFrames: 480,
  levels: null,
  outputId: inputId,
  outputSuppressed: true,
  micId: null,
  micGainDb: 0,
};

test("只读枚举用固定子命令，设备名缺失时不使用路径或 ID 替代", async () => {
  const device = { kind: "audiooutput", id: inputId, label: null };
  const result = await readEndpoints("engine", async (exe, args, options) => {
    assert.equal(exe, "engine");
    assert.deepEqual(args, ["devices", "--names"]);
    assert.deepEqual(Object.keys(options.env), ["SystemRoot"]);
    return { stdout: JSON.stringify([device]) };
  });
  assert.deepEqual(result, [{ ...device, label: "" }]);
  await assert.rejects(
    readEndpoints("engine", async () => ({ stdout: "[{}]" })),
    /DEVICE_LOST/,
  );
});

test("原生弹窗按接线显示，唯一成功回执才允许启动，挑战码不写入子进程", async () => {
  const actions = [];
  const { approve, approveRecording } = windowsApproval("engine", async (exe, args, options) => {
    assert.equal(exe, "engine");
    assert.deepEqual(args, ["confirm", args[1]]);
    assert.equal(options.signal, signal);
    assert.equal(options.env.AUDIOLENS_CONFIRM, "1");
    if (args[1] === "mix-listen") {
      assert.equal(options.env.AUDIOLENS_SOURCE_ID, inputId);
      assert.equal(options.env.AUDIOLENS_LISTEN_ID, outputId);
      assert.equal(options.env.AUDIOLENS_MIX_ID, micId);
    }
    if (/^(record|resume)/.test(args[1])) {
      assert.equal(options.env.AUDIOLENS_REQUESTER, "web");
      assert.equal(options.env.AUDIOLENS_TAKES, "F:\\takes");
    }
    assert.ok(!JSON.stringify(options.env).includes(code));
    actions.push(args[1]);
    return { stdout: '{"approved":true}\r\n' };
  });
  for (const r of [
    undefined,
    route,
    { ...route, outputId },
    { ...route, micId },
    mix,
    { kind: "monitor", inputId: micId, outputId },
  ])
    assert.equal(await approve(code, signal, false, r), true);
  for (const action of ["startRecording", "resumeRecording"]) {
    for (const [mode, microphone] of [
      ["loopback", true],
      ["loopback", false],
      ["monitor", true],
      ["playback", false],
    ])
      assert.equal(
        await approveRecording({ action, challenge: code, mode, microphone, source: "web", dir: "F:\\takes" }, signal),
        true,
      );
  }
  assert.equal(await approve("-", signal, false, route), false);
  assert.deepEqual(actions, [
    "control",
    "loopback",
    "listen",
    "mix",
    "mix-listen",
    "mic",
    "record-mix",
    "record-system",
    "record-mic",
    "record",
    "resume-mix",
    "resume-system",
    "resume-mic",
    "resume",
  ]);
  for (const stdout of ["", '{"approved":false}', '{"approved":true,"extra":1}', '{"approved":true}\n{}'])
    assert.equal(await windowsApproval("engine", async () => ({ stdout })).approve(code, signal), false);
});

test("拒绝并发确认、点击取消或中止后的迟到批准", async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  const prompt = windowsApproval("engine", () => gate.promise);
  const first = prompt.approve(code, controller.signal, false, route);
  assert.equal(await prompt.approve(code, signal, false, mix), false);
  controller.abort();
  gate.resolve({ stdout: '{"approved":true}' });
  assert.equal(await first, false);
  const denied = windowsApproval("engine", async () => {
    throw Object.assign(Error(), { code: 3 });
  });
  assert.equal(await denied.approve(code, signal), false);
});

test("源端仅提交静音，独立输出、麦克风与增益按批准内容逐一核对", () => {
  const silent = launch(route);
  assert.deepEqual(silent.args, ["host-loopback", "session", inputId, inputId, "silent", "-", "0"]);
  assert.deepEqual(silent.env, { AUDIOLENS_CAPTURE: "system" });
  assert.equal(silent.matches(initial), true);
  const second = launch(mix);
  assert.deepEqual(second.args, ["host-loopback", "session", outputId, inputId, "listen", micId, "-3.5"]);
  assert.deepEqual(second.env, { AUDIOLENS_CAPTURE: "system-mic" });
  const active = { ...initial, outputId, outputSuppressed: false, micId, micGainDb: -3.5 };
  assert.equal(second.matches(active), true);
  const published = new PublishedSession(active);
  for (const patch of [
    { micId: null, micGainDb: 0 },
    { micGainDb: -3 },
    { outputId: inputId },
    { mode: "monitor" },
    { outputSuppressed: true },
    { inputId: outputId },
  ]) {
    assert.equal(second.matches({ ...active, ...patch }), false);
    assert.throws(() => published.refresh({ ...active, ...patch }), /INCOMPLETE_SESSION/);
  }
  for (const patch of [
    { micId },
    { micGainDb: -2 },
    { outputSuppressed: false },
    { inputChannels: 3 },
    { inputPeriodFrames: 0 },
    { playback: {} },
    { levels: [] },
  ]) {
    const session = new PublishedSession(initial);
    assert.throws(() => session.refresh({ ...initial, ...patch }), /INCOMPLETE_SESSION/);
  }
  assert.throws(() => launch(route, { confirmed: false }), /APPROVAL_REQUIRED/);
  for (const options of [{ inputId }, { outputId }, { short: true }, { playback: { suppressed: false } }])
    assert.throws(() => launch(route, options), /INVALID_PARAM/);
  assert.throws(() => launch({ ...route, outputId: inputId }), /ROUTE_CYCLE/);
  const device = {
    kind: "audiooutput",
    id: inputId,
    probe: { supported: true, current: { format: { channels: 2, rate: 48000 }, frames: 480 } },
  };
  assert.equal(routeCheck(initial, [device]).input.state, "ok");
  assert.equal(routeCheck(initial, [{ ...device, kind: "audioinput" }]).input.state, "fault");
});

test("接管快照必须无麦、独立出声且运行中不可新增或丢失标记", () => {
  const listening = { ...initial, outputId, outputSuppressed: false };
  const managed = { ...listening, takeover: true };
  for (const bad of [
    { ...initial, takeover: true },
    { ...managed, micId },
    { ...managed, takeover: false },
    { ...managed, takeover: "true" },
    { ...managed, mode: "monitor" },
  ])
    assert.throws(() => new PublishedSession(bad), /INCOMPLETE_SESSION/);
  assert.throws(() => new PublishedSession(managed).refresh(listening), /INCOMPLETE_SESSION/);
  assert.throws(() => new PublishedSession(listening).refresh(managed), /INCOMPLETE_SESSION/);
  const session = new PublishedSession(managed);
  const end = { state: "idle", frame: initial.frame };
  for (const bad of [end, { ...end, restored: false }, { ...end, restored: 1 }])
    assert.throws(() => session.ended(bad), /INCOMPLETE_SESSION/);
  assert.equal(session.snapshot().state, "running");
  session.ended({ ...end, restored: true });
  assert.equal(Object.hasOwn(session.snapshot(), "takeover"), false);
  const muted = new PublishedSession({ ...managed, emergency: true });
  assert.throws(() => muted.ended({ ...end, restored: true }), /INCOMPLETE_SESSION/);
});

test("接管关流不能把缺失或失败的恢复回执当作 idle", async () => {
  for (const restored of [undefined, false, true]) {
    const host = lazyEngine(
      async () => ({
        snapshot: () => ({ ...initial, outputId, outputSuppressed: false, takeover: true }),
        close: async () => ({ state: "idle", exitCode: 0, restored }),
      }),
      async () => true,
    );
    await host.approve(code, signal, { ...route, outputId, takeover: true });
    const stop = host.engine.stop(initial.sessionId, initial.epoch);
    if (restored) assert.deepEqual(await stop, { state: "idle" });
    else {
      await assert.rejects(stop, /INCOMPLETE_SESSION/);
      await assert.rejects(host.stopEngine(), /INCOMPLETE_SESSION/);
    }
  }
});

test("接管监护丢失后停止报告未完成会话", async () => {
  const session = new PublishedSession({ ...initial, outputId, outputSuppressed: false, takeover: true });
  const host = lazyEngine(
    async () => session,
    async () => true,
  );
  await host.approve(code, signal, { ...route, outputId, takeover: true });
  session.lost("INCOMPLETE_SESSION");
  await assert.rejects(host.engine.stop(initial.sessionId, initial.epoch), /INCOMPLETE_SESSION/);
});

test("旧采集窗口断开后不停止新会话", async () => {
  let count = 0;
  const host = lazyEngine(
    async () => {
      const sessionId = String(++count);
      return { snapshot: () => ({ ...initial, sessionId }), close: async () => ({ state: "idle", exitCode: 0 }) };
    },
    async () => true,
  );
  await host.approve(code, signal, route);
  await host.stopEngine();
  await host.approve(code, signal, mix);
  await host.stopCapture("1");
  assert.equal(host.engine.snapshot().sessionId, "2");
  await host.stopCapture("2");
  assert.throws(() => host.engine.snapshot(), /DEVICE_LOST/);
  await host.close();
});

test("虚拟入口接管只随显式确认的 loopback 出声路由启用并带专门确认动作", async () => {
  const takeover = { ...route, outputId, takeover: true };
  const launched = launch(takeover);
  assert.deepEqual(launched.args, ["host-loopback", "session", outputId, inputId, "listen", "-", "0"]);
  assert.deepEqual(launched.env, { AUDIOLENS_CAPTURE: "system", AUDIOLENS_TAKEOVER: "1" });
  const listening = { ...initial, outputId, outputSuppressed: false };
  assert.equal(launched.matches({ ...listening, takeover: true }), true);
  assert.equal(launched.matches(listening), false);
  assert.equal(launched.matches({ ...listening, takeover: false }), false);
  assert.equal(launch({ ...route, outputId }).matches({ ...listening, takeover: true }), false);
  assert.deepEqual(launch({ ...route, outputId }).env, { AUDIOLENS_CAPTURE: "system" });
  for (const bad of [
    { ...route, takeover: true },
    { ...mix, takeover: true },
    { ...mix, micGainDb: 0, takeover: true },
    { ...route, outputId, takeover: false },
    { ...route, outputId, takeover: "true" },
    { ...route, outputId, takeover: undefined },
  ])
    assert.throws(() => launch(bad), /INVALID_PARAM/);
  const calls = [];
  const { approve } = windowsApproval("engine", async (exe, args, options) => {
    calls.push({ action: args[1], env: options.env });
    return { stdout: '{"approved":true}' };
  });
  await assert.rejects(approve(code, signal, false, { ...mix, takeover: true }), /INVALID_PARAM/);
  assert.equal(calls.length, 0);
  assert.equal(await approve(code, signal, false, takeover), true);
  assert.equal(calls[0].action, "takeover");
  assert.equal(calls[0].env.AUDIOLENS_SOURCE_ID, inputId);
  assert.equal(calls[0].env.AUDIOLENS_LISTEN_ID, outputId);
  assert.ok(!JSON.stringify(calls[0].env).includes(code));
});

test("快捷模式只免确认精确的无麦接管路由，其他路由继续交回本机确认", async () => {
  const calls = [];
  const fallback = async (...args) => {
    calls.push(args);
    return false;
  };
  const approve = autoTakeoverApproval(fallback, true);
  const managed = { ...route, outputId, takeover: true };
  assert.equal(await approve(code, signal, false, managed), true);
  assert.equal(await approve(code, signal, true, managed), true);
  assert.equal(calls.length, 0);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await approve(code, aborted.signal, false, managed), false);
  assert.equal(calls.length, 0);
  const invalid = [
    undefined,
    route,
    { ...managed, outputId: inputId },
    { ...managed, outputId: null },
    { ...managed, micId },
    { ...managed, micGainDb: 0.5 },
    { ...managed, extra: true },
    { ...managed, takeover: false },
    { ...managed, takeover: 1 },
    { ...managed, kind: "monitor" },
  ];
  for (const item of invalid) {
    assert.equal(await approve(code, signal, false, item), false, JSON.stringify(item));
  }
  assert.equal(calls.length, invalid.length);
  assert.ok(calls.every((args) => args[0] === code && args[1] === signal && args[2] === false));
  const direct = async () => true;
  assert.equal(autoTakeoverApproval(direct, false), direct);
});
