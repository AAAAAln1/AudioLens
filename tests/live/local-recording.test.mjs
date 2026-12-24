import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { serveLocal } from "../../scripts/live/local-http.mjs";

const start = {
  version: 1,
  requestId: "r1",
  sessionId: "s1",
  epoch: 2,
  baseRevision: 3,
  operation: "startRecording",
  args: { recordingVersion: 0, challenge: "ABCD1234" },
};
const applied = {
  status: "applied",
  requestId: "r1",
  epoch: 2,
  revision: 3,
  appliedFrame: "42",
  recordingVersion: 1,
  effectiveValues: { recording: "active", takeId: `take-${"a".repeat(32)}`, frames: "0" },
};

async function fixture(t) {
  const engine = {
    snapshot: () => ({ sessionId: "s1", revision: 3, recording: "off" }),
    emergency: () => ({ muted: true }),
    command: t.mock.fn(() => ({ status: "accepted" })),
    record: t.mock.fn(() => applied),
  };
  const { origin, close } = await serveLocal({
    engine,
    root: import.meta.dirname,
    files: {},
    approve: () => true,
    assetType: () => undefined,
  });
  t.after(close);
  async function call(route, body, { bearer = token, from = origin, signal } = {}) {
    const headers = { Origin: from, "Content-Type": "application/json" };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    const req = request(`${origin}/api/live/v1${route}`, { method: body ? "POST" : "GET", headers, signal });
    req.end(JSON.stringify(body));
    const [res] = await once(req, "response");
    return { status: res.statusCode, body: await json(res) };
  }
  const authorize = async (challenge) => (await call("/authorize", { challenge }, { bearer: null })).body;
  const auth = await authorize("12345678");
  const token = auth.token;
  assert.equal(auth.expiresIn, 300);
  async function pending(options) {
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    engine.record = (_, signal) => {
      entered.resolve(signal);
      return gate.promise;
    };
    const response = call("/commands", start, options);
    return { signal: await entered.promise, response, finish: () => gate.resolve(applied) };
  }
  return { call, close, engine, authorize, pending };
}

test("仅精确匹配的四种录音命令走 web 录音通道，已完成请求不再被撤销", async (t) => {
  const { call, engine } = await fixture(t);
  for (const operation of ["startRecording", "pauseRecording", "resumeRecording", "stopRecording"]) {
    const args = ["pauseRecording", "stopRecording"].includes(operation) ? { recordingVersion: 0 } : start.args;
    const body = { ...start, operation, args };
    assert.deepEqual(await call("/commands", body), { status: 200, body: applied });
    const [command, signal, source] = engine.record.mock.calls.at(-1).arguments;
    assert.deepEqual(command, body);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(source, "web");
  }
  assert.equal(engine.command.mock.callCount(), 0);
  for (const operation of ["applyTransaction", "StartRecording", "stopRecording ", ["pauseRecording"]]) {
    const body = { ...start, operation };
    assert.equal((await call("/commands", body)).status, 202);
    assert.deepEqual(engine.command.mock.calls.at(-1).arguments, [body]);
  }
  await call("/disconnect", {});
  assert.equal(engine.record.mock.callCount(), 4);
  for (const entry of engine.record.mock.calls) assert.equal(entry.arguments[1].aborted, false);
});

test("来源、凭据和当前会话均须通过校验", async (t) => {
  const { call, engine } = await fixture(t);
  assert.equal((await call("/commands", start, { from: "null" })).status, 403);
  assert.equal((await call("/commands", start, { bearer: null })).status, 401);
  assert.equal((await call("/commands", { ...start, sessionId: "s2" })).status, 403);
  engine.snapshot = async () => ({ sessionId: "s2" });
  assert.equal((await call("/commands", start)).status, 403);
  assert.equal(engine.record.mock.callCount(), 0);
});

test("录音不接受排队回执，错误按类型映射且不回退重试", async (t) => {
  const { engine, call } = await fixture(t);
  const post = () => call("/commands", start);
  engine.record = () => ({ status: "accepted" });
  assert.deepEqual(await post(), { status: 500, body: { reasonCode: "INCOMPLETE_SESSION" } });
  engine.record = () => ({ status: "rejected", reasonCode: "REVISION_CONFLICT" });
  assert.equal((await post()).status, 409);
  engine.record = t.mock.fn(async () => {
    throw new Error("APPROVAL_REQUIRED");
  });
  assert.deepEqual(await post(), { status: 403, body: { reasonCode: "APPROVAL_REQUIRED" } });
  assert.equal(engine.record.mock.callCount(), 1);
  delete engine.record;
  assert.deepEqual(await post(), { status: 422, body: { reasonCode: "UNSUPPORTED" } });
  assert.equal(engine.command.mock.callCount(), 0);
});

test("审批不阻塞紧急静音或快照，撤销仅取消该令牌的所有审批", { timeout: 5000 }, async (t) => {
  const { authorize, call, pending, engine } = await fixture(t);
  const other = await authorize("00000002");
  const a = await pending();
  const b = await pending();
  const c = await pending({ bearer: other.token });
  assert.deepEqual((await call("/emergency", {})).body, { muted: true });
  assert.deepEqual((await call("/sessions/s1")).body, engine.snapshot());
  assert.equal((await call("/disconnect", { all: true })).status, 400);
  assert.equal(a.signal.aborted, false);
  assert.equal((await call("/disconnect", {})).status, 200);
  for (const item of [a, b]) {
    assert.equal(item.signal.aborted, true);
    assert.deepEqual(await item.response, { status: 401, body: { reasonCode: "PERMISSION_DENIED" } });
    item.finish();
  }
  assert.equal(c.signal.aborted, false);
  c.finish();
  assert.equal((await c.response).status, 200);
});

test("客户端断开响应时取消审批，不撤销令牌", { timeout: 5000 }, async (t) => {
  const { pending, call } = await fixture(t);
  const client = new AbortController();
  const item = await pending({ signal: client.signal });
  const aborted = once(item.signal, "abort");
  const disconnected = assert.rejects(item.response, { code: "ABORT_ERR" });
  client.abort();
  await Promise.all([aborted, disconnected]);
  item.finish();
  assert.equal((await call("/sessions/s1")).status, 200);
});

test("令牌按原签发时间到期，不因等待审批续期", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { pending } = await fixture(t);
  t.mock.timers.tick(290000);
  const item = await pending();
  t.mock.timers.tick(9999);
  assert.equal(item.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(item.signal.aborted, true);
  assert.equal((await item.response).status, 401);
  item.finish();
});

test("关闭服务立即取消审批，不等待引擎完成", { timeout: 5000 }, async (t) => {
  const { close, pending } = await fixture(t);
  const item = await pending();
  const disconnected = assert.rejects(item.response, { code: "ECONNRESET" });
  const closing = close();
  assert.equal(item.signal.aborted, true);
  await Promise.all([closing, disconnected]);
  item.finish();
});
