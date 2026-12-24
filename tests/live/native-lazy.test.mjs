import assert from "node:assert/strict";
import { test } from "node:test";
import { lazyEngine } from "../../scripts/live/native-host.mjs";

const signal = new AbortController().signal;
const loopback = { kind: "loopback", inputId: "source", outputId: null, micId: null, micGainDb: 0 };
const monitor = { kind: "monitor", inputId: "source", outputId: "sink" };
const idle = { state: "idle", exitCode: 0, frame: "35" };

function fake(t, pid = 1, close = async () => idle) {
  const state = { state: "running", sessionId: `s${pid}`, epoch: 1, recording: "off" };
  return { pid, state, snapshot: () => ({ ...state }), close: t.mock.fn(close) };
}

test("旧调用保留参数个数，默认播放不能被采集请求替换", async (t) => {
  const child = fake(t);
  const open = t.mock.fn(() => child);
  const approve = t.mock.fn(() => true);
  const host = lazyEngine(open, approve);
  assert.equal(await host.approve("file", signal), true);
  assert.deepEqual(approve.mock.calls[0].arguments, ["file", signal, false]);
  assert.deepEqual(open.mock.calls[0].arguments, []);
  await assert.rejects(host.approve("capture", signal, monitor), /DEVICE_BUSY/);
  assert.equal(await host.openDirect(), child);
  assert.equal(child.close.mock.callCount(), 0);
  await host.close();
});

test("按全部路由字段复用，拒绝默认请求、不同端点、模式、麦克风或增益", async (t) => {
  const child = fake(t);
  const open = t.mock.fn(() => child);
  const approve = t.mock.fn(() => true);
  const host = lazyEngine(open, approve);
  const route = { ...loopback, outputId: "sink", micId: "mic", micGainDb: -3 };
  const pending = host.approve("first", signal, route);
  const original = { ...route };
  route.micGainDb = 0;
  assert.equal(await pending, true);
  assert.deepEqual(approve.mock.calls[0].arguments, ["first", signal, false, original]);
  assert.deepEqual(open.mock.calls[0].arguments, [original]);
  assert.equal(await host.approve("join", signal, Object.fromEntries(Object.entries(original).reverse())), true);
  for (const other of [
    undefined,
    monitor,
    route,
    { ...original, inputId: "other" },
    { ...original, outputId: null },
    { ...original, micId: null },
    { ...original, micId: "other" },
  ]) {
    await assert.rejects(host.approve("other", signal, other), /DEVICE_BUSY/);
  }
  await assert.rejects(host.openDirect(), /DEVICE_BUSY/);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(child.close.mock.callCount(), 0);
  assert.equal(host.pid, 1);
  await host.close();
});

test("失效时旧审批不能重开，拒绝恢复不换图，重新批准后使用新路由", async (t) => {
  const first = fake(t);
  const second = fake(t, 2);
  const open = t.mock.fn((route) => (route.kind === "monitor" ? first : second));
  const approve = t.mock.fn((code) => code !== "deny");
  const host = lazyEngine(open, approve);
  await host.approve("start", signal, monitor);
  assert.equal(await host.approve("join", signal, { ...monitor }), true);
  const late = host.approve("late", signal, monitor);
  first.state.state = "degraded";
  await assert.rejects(late, /DEVICE_LOST/);
  await assert.rejects(host.openDirect(), /DEVICE_BUSY/);
  assert.equal(await host.approve("deny", signal, loopback), false);
  assert.equal(first.close.mock.callCount(), 0);
  assert.equal(await host.approve("retry", signal, loopback), true);
  assert.deepEqual(approve.mock.calls.at(-1).arguments, ["retry", signal, true, loopback]);
  assert.deepEqual(open.mock.calls.at(-1).arguments, [loopback]);
  assert.equal(first.close.mock.callCount(), 1);
  assert.equal(host.pid, 2);
  await assert.rejects(host.approve("old", signal, monitor), /DEVICE_BUSY/);
  await host.close();
});

test("开流中不同路由和 CLI 不能借用同一请求，撤销后回收且不遗留采集参数", async (t) => {
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const controller = new AbortController();
  const child = fake(t);
  const file = fake(t, 2);
  const open = t.mock.fn((route) => {
    if (!route) return file;
    started.resolve();
    return ready.promise;
  });
  const host = lazyEngine(open, () => true);
  const request = host.approve("capture", controller.signal, loopback);
  await started.promise;
  await assert.rejects(host.openDirect(), /DEVICE_BUSY/);
  await assert.rejects(host.approve("other", signal, monitor), /DEVICE_BUSY/);
  assert.equal(await host.approve("repeat", signal, loopback), false);
  controller.abort();
  ready.resolve(child);
  assert.equal(await request, false);
  assert.equal(child.close.mock.callCount(), 1);
  assert.equal(host.pid, undefined);
  assert.equal(await host.openDirect(), file);
  assert.deepEqual(open.mock.calls[1].arguments, []);
  await host.close();
});

test("并发审批返回时复核路由，迟到的请求不能加入或换掉先启动的实例", async (t) => {
  const approval = Promise.withResolvers();
  const open = t.mock.fn(() => fake(t));
  const host = lazyEngine(open, (code) => (code === "late" ? approval.promise : true));
  const late = host.approve("late", signal, loopback);
  await host.approve("first", signal, monitor);
  approval.resolve(true);
  await assert.rejects(late, /DEVICE_BUSY/);
  assert.equal(await host.approve("join", signal, monitor), true);
  assert.equal(open.mock.callCount(), 1);
  await host.close();
});

test("会话与代次必须匹配，录音准备到收尾均阻止网页停机，托盘仍可强停", async (t) => {
  const child = fake(t);
  const host = lazyEngine(
    () => child,
    () => true,
    false,
  );
  await host.approve("start", signal, monitor);
  await assert.rejects(host.engine.stop("other", 1), /PERMISSION_DENIED/);
  await assert.rejects(host.engine.stop("s1", 2), /REVISION_CONFLICT/);
  for (const recording of ["arming", "active", "paused", "finalizing"]) {
    child.state.recording = recording;
    await assert.rejects(host.engine.stop("s1", 1), /REVISION_CONFLICT/);
  }
  assert.equal(child.close.mock.callCount(), 0);
  assert.deepEqual(await host.stopEngine(), idle);
  await assert.rejects(host.openDirect(), /APPROVAL_REQUIRED/);
  await host.close();
  assert.equal(child.close.mock.callCount(), 1);
});

test("停机立即隔离旧请求，等待真实退出，下一代默认播放不复活采集", async (t) => {
  const approval = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const first = fake(t, 1, () => exit.promise);
  const second = fake(t, 2);
  const open = t.mock.fn((route) => (route ? first : second));
  const host = lazyEngine(open, (code) => (code === "late" ? approval.promise : true));
  await host.approve("start", signal, loopback);
  const late = host.approve("late", signal, loopback);
  const stop = host.engine.stop("s1", 1);
  const tray = host.stopEngine();
  await assert.rejects(host.engine.stop("s1", 1), /DEVICE_LOST/);
  await assert.rejects(host.openDirect(), /DEVICE_LOST/);
  assert.equal(await host.approve("new", signal, monitor), false);
  assert.throws(() => host.engine.snapshot(), /DEVICE_LOST/);
  assert.equal(open.mock.callCount(), 1);
  exit.resolve(idle);
  assert.deepEqual(await stop, { state: "idle" });
  assert.deepEqual(await tray, idle);
  assert.equal(first.close.mock.callCount(), 1);
  assert.equal(await host.openDirect(), second);
  approval.resolve(true);
  assert.equal(await late, false);
  await assert.rejects(host.engine.stop("s1", 1), /PERMISSION_DENIED/);
  assert.equal(second.close.mock.callCount(), 0);
  assert.deepEqual(open.mock.calls[1].arguments, []);
  assert.deepEqual(await host.engine.stop("s2", 1), { state: "idle" });
  await host.close();
  assert.equal(second.close.mock.callCount(), 1);
});

test("底层开流完成后审批返回前撤销，回收本次实例", async (t) => {
  const controller = new AbortController();
  const child = fake(t);
  const ready = Promise.withResolvers();
  const started = Promise.withResolvers();
  const host = lazyEngine(
    () => {
      started.resolve();
      return ready.promise;
    },
    () => true,
  );
  const pending = host.approve("start", controller.signal, monitor);
  await started.promise;
  ready.resolve(child);
  queueMicrotask(() => controller.abort());
  assert.equal(await pending, false);
  assert.equal(host.pid, undefined);
  assert.equal(child.close.mock.callCount(), 1);
  await host.close();
});

test("恢复期间强停等待旧实例退出，禁止并发打开下一代", async (t) => {
  const exit = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const first = fake(t, 1, () => {
    closing.resolve();
    return exit.promise;
  });
  const open = t.mock.fn(() => first);
  const host = lazyEngine(open, () => true);
  await host.approve("first", signal, monitor);
  first.state.state = "degraded";
  const recovering = host.approve("recover", signal, loopback);
  await closing.promise;
  const stop = host.stopEngine();
  await assert.rejects(host.openDirect(), /DEVICE_LOST/);
  assert.equal(await host.approve("late", signal, monitor), false);
  exit.resolve(idle);
  await stop;
  assert.equal(await recovering, false);
  assert.equal(host.pid, undefined);
  assert.equal(first.close.mock.callCount(), 1);
  assert.equal(open.mock.callCount(), 1);
  await host.close();
});

test("缺失或异常退出回执不能报告停机成功", async (t) => {
  for (const result of [undefined, { state: "idle" }, { ...idle, exitCode: 1 }, { ...idle, state: "running" }]) {
    const child = fake(t, 1, () => result);
    const host = lazyEngine(
      () => child,
      () => true,
    );
    await host.openDirect();
    await assert.rejects(host.engine.stop("s1", 1), /INCOMPLETE_SESSION/);
    assert.equal(child.close.mock.callCount(), 1);
    await host.close();
  }
});

test("显式退出不因历史接管不完整或关流失败而卡死", async (t) => {
  const child = fake(t);
  child.terminate = t.mock.fn();
  child.state.takeover = true;
  child.state.outputSuppressed = false;
  child.close = async () => ({ state: "running", exitCode: 1, restored: false });
  const host = lazyEngine(
    () => child,
    () => true,
  );
  await host.approve("start", signal, { ...loopback, outputId: "sink", takeover: true });
  assert.deepEqual(await host.quit(), { state: "idle", exitCode: 0 });
  assert.equal(child.terminate.mock.callCount(), 1);
  // 再次退出或释放资源也不得残留未完成标记。
  assert.deepEqual(await host.quit(), { state: "idle", exitCode: 0 });
});
