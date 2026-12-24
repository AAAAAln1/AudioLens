import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { captureLease, routeCheck, validateInput } from "../../scripts/live/native-route.mjs";
import { openNative, PublishedSession } from "../../scripts/live/native-bridge.mjs";
import { startHost, terminalApproval } from "../../scripts/live/native-host.mjs";
import { programLevel } from "../../scripts/live/remote-engine.mjs";

const inputId = "a".repeat(64),
  outputId = "b".repeat(64);
const snapshot = {
  mode: "monitor",
  inputId,
  outputId,
  inputRate: 44100,
  inputChannels: 1,
  inputPeriodFrames: 441,
  levels: null,
  rate: 48000,
  periodFrames: 480,
  bufferFrames: 960,
  recording: "off",
  channelId: "main",
  frame: "480",
  callbacks: 1,
  sessionId: "abc",
  epoch: 1,
  revision: 0,
  emergency: false,
  state: "running",
  params: { bass: 0 },
};

test("只接受明确双端点且经本机确认的监听请求，永不回退系统默认", async () => {
  assert.throws(() => openNative({ inputId, outputId }), /APPROVAL_REQUIRED/);
  assert.throws(() => openNative({ inputId, confirmed: true }), /INVALID_PARAM/);
  assert.throws(() => openNative({ inputId, outputId: inputId, confirmed: true }), /INVALID_PARAM/);
  await assert.rejects(startHost({ background: true }), /不同的完整/);
  await assert.rejects(startHost({ inputId, outputId: inputId }), /不同的完整/);
  await assert.rejects(startHost({ autoTakeover: true }), /自动接管仅用于快捷本机模式/);
  await assert.rejects(startHost({ quick: true, autoTakeover: "yes" }), /自动接管仅用于快捷本机模式/);
  const lines = new EventEmitter();
  for (const background of [false, true]) {
    const prompts = [];
    const ask = terminalApproval(lines, { write: (v) => prompts.push(v) }, 1000, { inputId, outputId, background });
    for (const answer of ["ABCDEF12", "MONITOR ABCDEF12", "MONITOR BACKGROUND ABCDEF12"]) {
      const p = ask("ABCDEF12", new AbortController().signal);
      lines.emit("line", answer);
      assert.equal(await p, answer === (background ? "MONITOR BACKGROUND ABCDEF12" : "MONITOR ABCDEF12"));
    }
    assert.ok(prompts.every((text) => text.includes(inputId.slice(0, 12)) && !text.includes(inputId)));
  }
});

test("只有当前会话的最后一个授权连接断开才停止采集，旧连接没有控制权", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = t.mock.fn();
  const lease = captureLease(stop);
  lease.arm("old");
  const old = lease.attach("old");
  lease.arm("current");
  const a = lease.attach("current"),
    b = lease.attach("current");
  old();
  a();
  a();
  t.mock.timers.tick(5001);
  assert.equal(stop.mock.callCount(), 0);
  b();
  assert.equal(stop.mock.callCount(), 1);
  lease.arm("orphan");
  assert.equal(lease.attach("other"), undefined);
  t.mock.timers.tick(5001);
  assert.equal(stop.mock.callCount(), 2);
  lease.arm("closing");
  lease.close();
  t.mock.timers.tick(5001);
  assert.equal(stop.mock.callCount(), 2);
});

test("双工监测仅发布新鲜的独立声道电平，拒绝旧会话替换格式或输入", () => {
  const journal = new PublishedSession(snapshot);
  assert.equal(journal.snapshot().levels, null);
  const levels = [
    [0.1, 0.2, 0.4, 0.5],
    [0.2, 0.3, 0.4, 0.5],
    [0, 0, 0, 0],
  ];
  journal.refresh({ ...snapshot, levels });
  levels[0][1] = 0.9;
  assert.equal(journal.snapshot().levels[0][1], 0.2);
  for (const change of [
    { inputRate: 96000 },
    { inputChannels: 2 },
    { inputId: "e".repeat(64) },
    { levels: [[], [], []] },
    { mode: "silence", inputId: null },
  ])
    assert.throws(() => journal.refresh({ ...snapshot, ...change }), /INCOMPLETE_SESSION/);
  for (const change of [
    { levels: [...levels, levels[0]] },
    { levels: [[NaN, 0, 0, 0], levels[1], levels[2]] },
    { inputId: outputId },
    { inputPeriodFrames: 0 },
  ])
    assert.equal(validateInput({ ...snapshot, ...change }), false);
});

test("主路遥测只读取已确认输出，丢失、零值、陈旧数据互不混淆", (t) => {
  const clock = t.mock.method(performance, "now", () => 100);
  const s = {
    ...snapshot,
    levels: [
      [1, 1, 1, 1],
      [0.2, 0.3, 0.4, 0.5],
      [0.01, 0.1, 0.6, 0.7],
    ],
  };
  const journal = new PublishedSession(s);
  assert.deepEqual(programLevel(journal.snapshot()), { db: -20 });
  clock.mock.mockImplementation(() => 600);
  journal.refresh(s);
  assert.equal(journal.snapshot().levels, null);
  assert.equal(programLevel(journal.snapshot()), null);
  journal.refresh({ ...s, callbacks: 2, frame: "960", levels: [s.levels[0], s.levels[1], [0, 0, 0, 0]] });
  assert.deepEqual(programLevel(journal.snapshot()), { silence: true });
  journal.lost("DEVICE_LOST");
  assert.equal(programLevel(journal.snapshot()), null);
  assert.equal(programLevel({ ...s, mode: "silence" }), null);
});

test("路由检查按完整 ID 与方向只读比对，分别列出媒体、控制台与通信默认，不能从格式推断可听", () => {
  const device = (id, kind, rate, roles = []) => ({
    id,
    kind,
    roles,
    label: "同名耳机",
    probe: { supported: true, current: { format: { rate, channels: 2 }, frames: 480 } },
  });
  const list = [
    device(inputId, "audioinput", 44100),
    device(outputId, "audiooutput", 48000, ["multimedia"]),
    device("c".repeat(64), "audiooutput", 48000, ["communications"]),
  ];
  const initial = JSON.stringify(list);
  const result = routeCheck(snapshot, list);
  assert.equal(result.input.state, "ok");
  assert.equal(result.output.state, "ok");
  assert.deepEqual(result.defaults, {
    console: null,
    multimedia: { matchesActive: true },
    communications: { matchesActive: false },
  });
  assert.equal(result.physicalPlayback, "unknown");
  assert.equal(result.applicationPath, "unknown");
  assert.equal(result.systemWrites, 0);
  assert.equal(JSON.stringify(list), initial);
  for (const secret of [outputId, inputId, "同名耳机"]) assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(routeCheck(snapshot, list.slice(1)).input.reasonCode, "DEVICE_LOST");
  assert.equal(routeCheck(snapshot, [...list, list[1]]).output.state, "unknown");
  assert.equal(routeCheck({ ...snapshot, rate: 96000 }, list).output.reasonCode, "FORMAT_CHANGED");
  assert.equal(routeCheck(snapshot, [{ ...list[1], reasonCode: "DEVICE_BUSY" }]).output.reasonCode, "DEVICE_BUSY");
});
