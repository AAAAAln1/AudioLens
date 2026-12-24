import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { serveLocal } from "../../scripts/live/local-http.mjs";

const api = "/api/live/v1";
const page = "<!doctype html><html><head></head><body></body></html>";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const command = {
  version: 1,
  requestId: "abc",
  sessionId: "s1",
  epoch: 2,
  baseRevision: 3,
  operation: "applyTransaction",
  args: { edits: [] },
};

async function fixture(t, approve = async () => true) {
  const root = await mkdtemp(join(tmpdir(), "audiolens-http-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "index.html"), page);
  await writeFile(join(root, "assets/test.js"), "1");
  await writeFile(join(root, "assets/other.js"), "2");
  const files = { "index.html": digest(page), "assets/test.js": digest("1") };
  const engine = {
    snapshot: async () => ({ sessionId: "s1", revision: 3 }),
    capabilities: async () => ({ supported: true }),
    devices: async () => [],
    emergency: t.mock.fn(async () => ({ muted: true })),
    command: t.mock.fn(async () => ({ status: "accepted" })),
    subscribe: t.mock.fn(() => () => {}),
  };
  const options = {
    root,
    files,
    approve,
    engine,
    assetType: (name) => (name.endsWith(".js") ? "text/javascript" : undefined),
  };
  const { origin, close } = await serveLocal(options);
  t.after(close);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

  function call(path, { body, token, headers, method = body === undefined ? "GET" : "POST" } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        origin,
        {
          path,
          method,
          headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(body !== undefined && { Origin: origin, "Content-Type": "application/json" }),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res
            .setEncoding("utf8")
            .on("data", (chunk) => (text += chunk))
            .on("end", () => {
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: text && res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : text,
              });
            });
        },
      );
      req.on("error", reject);
      req.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  }
  const authorize = (challenge = "ABCDEF01") => call(`${api}/authorize`, { body: { challenge } });
  function socket(headers = {}, suffix = "") {
    const ws = new WebSocket(`${origin.replace("http:", "ws:")}${api}/events${suffix}`, {
      headers: { Origin: origin, ...headers },
    });
    t.after(() => ws.terminate());
    return ws;
  }
  return { origin, close, call, engine, authorize, socket, options };
}

test("清单、响应标记、资源类型与磁盘完整性", async (t) => {
  const { call, options, origin } = await fixture(t);
  const html = await call("/");
  assert.match(html.body, /<head><meta name="audiolens-native" content="1">/);
  assert.equal(html.headers["cache-control"], "no-store");
  assert.equal(await readFile(join(options.root, "index.html"), "utf8"), page);
  assert.equal((await call("/assets/test.js")).headers["content-type"], "text/javascript");
  assert.equal((await call("/assets/test.js", { method: "HEAD" })).body, "");
  for (const path of ["/assets/other.js", "/../index.html", "/%2e%2e/index.html", "/__proto__"]) {
    assert.equal((await call(path)).status, 404);
  }
  await writeFile(join(options.root, "assets/test.js"), "2");
  assert.equal((await call("/assets/test.js")).status, 500);
  await assert.rejects(serveLocal({ ...options, port: Number(new URL(origin).port) }), { code: "EADDRINUSE" });
});

test("Host、Origin、Fetch Metadata 和凭据位置", async (t) => {
  const { call, origin, authorize } = await fixture(t);
  const { token, sessionId, expiresIn } = (await authorize()).body;
  assert.equal(sessionId, "s1");
  assert.ok(expiresIn > 0);
  const path = `${api}/capabilities`;
  for (const headers of [
    {},
    { Origin: "null" },
    { Origin: origin + "/" },
    { Origin: origin, Host: "localhost" },
    { "Sec-Fetch-Site": "same-site" },
    { Origin: [origin, origin] },
  ]) {
    assert.equal((await call(path, { token, headers })).status, 403);
  }
  const headers = { "Sec-Fetch-Site": "same-origin" };
  assert.equal((await call(path, { headers })).status, 401);
  assert.deepEqual((await call(path, { headers, token })).body, { supported: true });
  assert.equal((await call(`${path}?token=placeholder`, { headers })).status, 400);
  assert.equal((await call(`${api}/emergency`, { token, body: {}, headers: { Origin: "null" } })).status, 403);
  assert.equal((await call("/", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("审批互斥、一次性核对、严格布尔值和失败限速", async (t) => {
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const approve = t.mock.fn(async (challenge) => {
    entered.resolve(challenge);
    return pending.promise;
  });
  const { authorize } = await fixture(t, approve);
  const first = authorize();
  assert.equal(await entered.promise, "ABCDEF01");
  assert.equal((await authorize("00000002")).status, 429);
  pending.resolve(1);
  assert.equal((await first).status, 403);
  assert.equal((await authorize()).status, 403);
  for (const value of ["abcdef12", 12345678, "1234"]) assert.equal((await authorize(value)).status, 400);
  assert.equal((await authorize("00000003")).status, 429);
  assert.equal(approve.mock.callCount(), 1);
});

test("原生回执、错误脱敏和跨会话隔离", async (t) => {
  const { call, engine, origin, authorize } = await fixture(t);
  const { token } = (await authorize()).body;
  const get = (path) => call(api + path, { token, headers: { Origin: origin } });
  assert.deepEqual((await get("/devices")).body, []);
  assert.deepEqual((await get("/sessions/s1")).body, await engine.snapshot());
  assert.equal((await get("/sessions/s2")).status, 403);
  const post = (body) => call(`${api}/commands`, { token, body });
  assert.equal((await post({ ...command, sessionId: "s2" })).status, 403);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post('{"value":1e400}')).status, 400);
  assert.equal((await post({ data: "x".repeat(65536) })).status, 413);
  assert.equal(engine.command.mock.callCount(), 0);
  assert.equal((await post(command)).status, 202);
  assert.deepEqual(engine.command.mock.calls[0].arguments, [command]);
  engine.command = async () => ({ status: "applied", appliedFrame: "42" });
  assert.equal((await post(command)).status, 200);
  engine.command = async () => ({ status: "rejected", reasonCode: "REVISION_CONFLICT" });
  assert.equal((await post(command)).status, 409);
  engine.command = async () => {
    throw new Error("INVALID_PARAM");
  };
  assert.equal((await post(command)).status, 400);
  engine.devices = async () => {
    throw new Error("private detail");
  };
  assert.deepEqual((await get("/devices")).body, { reasonCode: "INCOMPLETE_SESSION" });
  const emergency = (body) => call(`${api}/emergency`, { token, body });
  assert.equal((await emergency({ x: 1 })).status, 400);
  assert.deepEqual((await emergency({})).body, { muted: true });
  engine.snapshot = () => ({ sessionId: "s2" });
  assert.equal((await emergency({})).status, 403);
  assert.equal(engine.emergency.mock.callCount(), 1);
});

test("普通命令和设备读取均挂起时，同步已发布快照仍可直接紧急静音", { timeout: 5000 }, async (t) => {
  const { call, engine, origin, authorize } = await fixture(t);
  engine.snapshot = () => ({ sessionId: "s1" });
  const { token } = (await authorize()).body;
  const gate = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const queued = Promise.withResolvers();
  engine.devices = async () => {
    reading.resolve();
    await gate.promise;
    return [];
  };
  engine.command = async () => {
    queued.resolve();
    await gate.promise;
    return { status: "accepted" };
  };
  const requests = Promise.all([
    call(`${api}/commands`, { token, body: command }),
    call(`${api}/devices`, { token, headers: { Origin: origin } }),
  ]);
  await Promise.all([reading.promise, queued.promise]);
  try {
    assert.deepEqual((await call(`${api}/emergency`, { token, body: {} })).body, { muted: true });
  } finally {
    gate.resolve();
    await requests;
  }
});

test("WS 拒绝无效握手和非法首帧", { timeout: 5000 }, async (t) => {
  const { socket, engine, authorize } = await fixture(t);
  const { token } = (await authorize()).body;
  for (const [headers, suffix] of [
    [{ Origin: "null", "Sec-Fetch-Site": "same-site" }],
    [{ Host: "localhost", "Sec-Fetch-Site": "same-site" }],
    [{ "Sec-Fetch-Site": "cross-site" }],
    [{}, "?token=placeholder"],
  ]) {
    const [error] = await once(socket(headers, suffix), "error");
    assert.match(error.message, /403/);
  }
  for (const frame of [
    { token, after: -1 },
    { token, after: 0.5 },
    { token: "bad", after: 0 },
    { token, after: 0, extra: 1 },
    "x".repeat(2048),
    Buffer.from("{}"),
  ]) {
    const ws = socket();
    await once(ws, "open");
    ws.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame));
    await once(ws, "close");
  }
  assert.equal(engine.subscribe.mock.callCount(), 0);
});

test("模拟 Chromium 两种同源 WS 请求头，连续开关 100 次同一引擎订阅", { timeout: 15000 }, async (t) => {
  const { socket, engine, authorize } = await fixture(t);
  const { token } = (await authorize()).body;
  let active = 0;
  for (let i = 0; i < 100; i++) {
    const released = Promise.withResolvers();
    engine.subscribe = (after, emit) => {
      active++;
      emit({ sequence: after + 1 });
      return () => {
        active--;
        released.resolve();
      };
    };
    const ws = socket({ "Sec-Fetch-Site": i % 2 ? "same-site" : "same-origin" });
    await once(ws, "open");
    ws.send(JSON.stringify({ token, after: i }));
    assert.equal(JSON.parse((await once(ws, "message"))[0]).sequence, i + 1);
    assert.equal(active, 1);
    ws.close();
    await released.promise;
    assert.equal(active, 0);
  }
});

test("会话切换后停止向旧订阅推送无 sessionId 的事件", { timeout: 5000 }, async (t) => {
  const { socket, engine, authorize } = await fixture(t);
  const { token } = (await authorize()).body;
  const ready = Promise.withResolvers();
  const unsubscribe = t.mock.fn();
  engine.subscribe = (_, emit) => {
    ready.resolve(emit);
    return unsubscribe;
  };
  const ws = socket();
  const received = t.mock.fn();
  ws.on("message", received);
  await once(ws, "open");
  ws.send(JSON.stringify({ token, after: 0 }));
  const emit = await ready.promise;
  engine.snapshot = () => ({ sessionId: "s2" });
  emit({ sequence: 1 });
  await once(ws, "close");
  assert.equal(received.mock.callCount(), 0);
  assert.equal(unsubscribe.mock.callCount(), 1);
});

test("等待异步快照时新增事件须重新核对会话", { timeout: 5000 }, async (t) => {
  const { socket, engine, authorize } = await fixture(t);
  const { token } = (await authorize()).body;
  const ready = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const pending = Promise.withResolvers();
  engine.subscribe = (_, emit) => {
    ready.resolve(emit);
    return () => {};
  };
  const ws = socket();
  const received = [];
  ws.on("message", (data) => received.push(JSON.parse(data).sequence));
  await once(ws, "open");
  ws.send(JSON.stringify({ token, after: 0 }));
  const emit = await ready.promise;
  engine.snapshot = () => {
    reading.resolve();
    return pending.promise;
  };
  emit({ sequence: 1 });
  await reading.promise;
  engine.snapshot = () => ({ sessionId: "s2" });
  emit({ sequence: 2 });
  pending.resolve({ sessionId: "s1" });
  await once(ws, "close");
  assert.ok(!received.includes(2));
});

test("WS 回放、只读、超限断开和关闭释放", { timeout: 5000 }, async (t) => {
  const { socket, engine, authorize, close } = await fixture(t);
  const { token } = (await authorize()).body;
  const unsubscribe = t.mock.fn();
  engine.subscribe = (after, emit) => {
    emit(after === 9 ? { data: "x".repeat(262144) } : { sequence: after + 1 });
    return unsubscribe;
  };
  for (const after of [7, 9, 11]) {
    const ws = socket();
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.send(JSON.stringify({ token, after }));
    if (after !== 9) {
      assert.deepEqual(JSON.parse((await once(ws, "message"))[0]), { sequence: after + 1 });
      if (after === 7) ws.send("{}");
      else await Promise.all([close(), close()]);
    }
    await closed;
  }
  assert.equal(unsubscribe.mock.callCount(), 3);
});

test("主动撤销本窗口授权，同一图的其他窗口继续可用", { timeout: 5000 }, async (t) => {
  const { socket, engine, authorize, call, origin } = await fixture(t);
  const { token } = (await authorize()).body;
  const other = (await authorize("1234ABCD")).body.token;
  const unsubscribe = t.mock.fn();
  engine.subscribe = (_, emit) => {
    emit({ sequence: 1 });
    return unsubscribe;
  };
  const ws = socket();
  await once(ws, "open");
  ws.send(JSON.stringify({ token, after: 0 }));
  await once(ws, "message");
  const closed = once(ws, "close");
  assert.equal((await call(`${api}/disconnect`, { token, body: { all: true } })).status, 400);
  assert.equal((await call(`${api}/disconnect`, { token, body: {} })).status, 200);
  await closed;
  assert.equal(unsubscribe.mock.callCount(), 1);
  assert.equal((await call(`${api}/emergency`, { token, body: {} })).status, 401);
  assert.equal((await call(`${api}/devices`, { token: other, headers: { Origin: origin } })).status, 200);
});

test("到期同时拒绝 HTTP 和断开已授权订阅", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { socket, engine, authorize, call, origin } = await fixture(t);
  const { token, expiresIn } = (await authorize()).body;
  const unsubscribe = t.mock.fn();
  engine.subscribe = (_, emit) => {
    emit({ sequence: 1 });
    return unsubscribe;
  };
  const ws = socket();
  await once(ws, "open");
  ws.send(JSON.stringify({ token, after: 0 }));
  await once(ws, "message");
  const closed = once(ws, "close");
  t.mock.timers.tick(expiresIn * 1000);
  await closed;
  assert.equal(unsubscribe.mock.callCount(), 1);
  assert.equal((await call(`${api}/devices`, { token, headers: { Origin: origin } })).status, 401);
});
