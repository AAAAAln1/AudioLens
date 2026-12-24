import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { serveLocal } from "../../scripts/live/local-http.mjs";

const pause = {
  version: 1,
  sessionId: "s1",
  requestId: "web-1",
  epoch: 1,
  baseRevision: 0,
  operation: "pauseMedia",
  args: { playbackVersion: 0 },
};

async function fixture(t) {
  const engine = {
    snapshot: () => ({ sessionId: "s1" }),
    media: t.mock.fn(() => ({ status: "applied" })),
    command: t.mock.fn(() => ({ status: "accepted" })),
    emergency: () => ({ muted: true }),
  };
  const { origin, close } = await serveLocal({
    engine,
    root: import.meta.dirname,
    files: {},
    approve: () => true,
    assetType: () => undefined,
  });
  t.after(close);
  async function post(body, { route = "commands", bearer = token, from = origin, signal } = {}) {
    const headers = { Origin: from, "Content-Type": "application/json" };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    const req = request(`${origin}/api/live/v1/${route}`, { method: "POST", headers, signal });
    req.end(JSON.stringify(body));
    const [res] = await once(req, "response");
    return { status: res.statusCode, body: await json(res) };
  }
  const authorize = async (challenge) => (await post({ challenge }, { route: "authorize", bearer: null })).body.token;
  const token = await authorize("DEAD1234");
  async function pending(options) {
    const entered = Promise.withResolvers();
    const done = Promise.withResolvers();
    engine.media = (_, signal) => {
      entered.resolve(signal);
      return done.promise;
    };
    const response = post(pause, options);
    return { response, signal: await entered.promise, finish: () => done.resolve({ status: "applied" }) };
  }
  return { engine, post, authorize, close, pending };
}

test("同源六种媒体命令只走 web，参数命令仍可返回 202", async (t) => {
  const { engine, post } = await fixture(t);
  for (const [operation, args] of Object.entries({
    loadMedia: { source: "file" },
    pauseMedia: {},
    playMedia: {},
    seekMedia: { position: "12" },
    loopMedia: { loop: true },
    unloadMedia: {},
  })) {
    const body = { ...pause, operation, args: { playbackVersion: 0, ...args } };
    assert.equal((await post(body)).status, 200);
    const [cmd, signal, source] = engine.media.mock.calls.at(-1).arguments;
    assert.deepEqual(cmd, body);
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.equal(source, "web");
  }
  assert.equal(engine.media.mock.callCount(), 6);
  assert.equal(engine.command.mock.callCount(), 0);
  assert.equal((await post({ ...pause, operation: "applyTransaction" })).status, 202);
  assert.equal(engine.command.mock.callCount(), 1);
});

test("权限、路径和额外字段在 HTTP 层拦截；拒绝排队回执且不回退", async (t) => {
  const { post, engine } = await fixture(t);
  assert.equal((await post(pause, { bearer: null })).status, 401);
  assert.equal((await post(pause, { from: "null" })).status, 403);
  assert.equal((await post({ ...pause, sessionId: "other" })).status, 403);
  assert.equal((await post({ ...pause, source: "web" })).status, 400);
  const args = { playbackVersion: 0, source: "file", path: "C:\\private.wav" };
  assert.equal((await post({ ...pause, operation: "loadMedia", args })).status, 400);
  assert.equal(engine.media.mock.callCount(), 0);
  engine.media = () => ({ status: "accepted" });
  assert.deepEqual(await post(pause), { status: 500, body: { reasonCode: "INCOMPLETE_SESSION" } });
  engine.media = () => ({ status: "rejected", reasonCode: "REVISION_CONFLICT" });
  assert.equal((await post(pause)).status, 409);
  delete engine.media;
  assert.equal((await post(pause)).status, 422);
  assert.equal(engine.command.mock.callCount(), 0);
});

test("撤销只影响当前令牌，挂起选择不阻塞紧急静音", { timeout: 5000 }, async (t) => {
  const { post, authorize, pending } = await fixture(t);
  const a = await pending();
  const b = await pending({ bearer: await authorize("00000002") });
  assert.equal((await post({}, { route: "emergency" })).body.muted, true);
  assert.equal((await post({}, { route: "disconnect" })).status, 200);
  assert.equal(a.signal.aborted, true);
  assert.equal((await a.response).status, 401);
  assert.equal(b.signal.aborted, false);
  a.finish();
  b.finish();
  assert.equal((await b.response).status, 200);
});

test("媒体请求按令牌原始到期时间取消", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { pending } = await fixture(t);
  t.mock.timers.tick(299000);
  const item = await pending();
  t.mock.timers.tick(1000);
  assert.equal(item.signal.aborted, true);
  assert.equal((await item.response).status, 401);
  item.finish();
});

test("客户端断连与服务关闭都撤销媒体请求", { timeout: 5000 }, async (t) => {
  const { pending, close } = await fixture(t);
  const controller = new AbortController();
  const first = await pending({ signal: controller.signal });
  const aborted = once(first.signal, "abort");
  const client = assert.rejects(first.response, { code: "ABORT_ERR" });
  controller.abort();
  await Promise.all([aborted, client]);
  first.finish();
  const second = await pending();
  const server = assert.rejects(second.response, { code: "ECONNRESET" });
  await Promise.all([close(), server]);
  assert.equal(second.signal.aborted, true);
  second.finish();
});
