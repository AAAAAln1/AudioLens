import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { serveLocal } from "../../scripts/live/local-http.mjs";

const api = "/api/live/v1";
const inputId = "a".repeat(64);
const outputId = "b".repeat(64);
const micId = "c".repeat(64);
const monitor = { kind: "monitor", inputId, outputId };
const loopback = { kind: "loopback", inputId, outputId, micId, micGainDb: -0.5 };
const stopBody = { sessionId: "s1", epoch: 2 };
const marker = '<meta name="audiolens-quick" content="1">';

async function fixture(t, sources = async () => []) {
  const root = await mkdtemp(join(tmpdir(), "audiolens-quick-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const page = "<html><head></head></html>";
  await writeFile(join(root, "index.html"), page);
  const files = { "index.html": createHash("sha256").update(page).digest("hex") };
  const snapshot = { ...stopBody, recording: "off" };
  const approve = t.mock.fn(async () => true);
  const engine = {
    snapshot: t.mock.fn(async () => ({ ...snapshot })),
    stop: t.mock.fn(async () => ({ state: "idle" })),
    subscribe: (_after, send) => {
      send({ ready: true });
      return () => {};
    },
  };
  const { origin, close } = await serveLocal({
    root,
    files,
    engine,
    approve,
    assetType: () => null,
    ...(sources && { sources }),
  });
  t.after(close);

  function post(route, body, token, headers) {
    return new Promise((resolve, reject) => {
      const req = request(
        origin,
        {
          path: api + route,
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...(token && { Authorization: `Bearer ${token}` }),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res
            .setEncoding("utf8")
            .on("data", (chunk) => (text += chunk))
            .on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  let sequence = 0;
  async function authorize(route) {
    const result = await post("/authorize", { challenge: String(++sequence).padStart(8, "0"), route });
    assert.equal(result.status, 200);
    assert.match(result.body.token, /^[\w-]{43}$/);
    return result.body.token;
  }

  async function subscribe(token) {
    const ws = new WebSocket(origin.replace("http:", "ws:") + api + "/events", { origin });
    t.after(() => ws.terminate());
    await once(ws, "open");
    const ready = once(ws, "message");
    ws.send(JSON.stringify({ token, after: 0 }));
    await ready;
    return ws;
  }
  return { origin, post, authorize, subscribe, engine, snapshot, approve };
}

test("续期必须持有在线窗口，旧令牌立即失效，撤销新令牌仍关闭原连接", async (t) => {
  const { post, authorize, subscribe, snapshot } = await fixture(t);
  const token = await authorize(loopback);
  snapshot.state = "running";
  assert.equal((await post("/renew", {}, token)).status, 403);
  const socket = await subscribe(token);
  assert.equal((await post("/renew", { route: monitor }, token)).status, 400);
  const { status, body } = await post("/renew", {}, token);
  assert.equal(status, 200);
  assert.notEqual(body.token, token);
  assert.equal(body.expiresIn, 300);
  assert.equal(body.sessionId, snapshot.sessionId);
  assert.equal((await post("/renew", {}, token)).status, 401);
  assert.equal((await post("/stop", stopBody, token)).status, 401);
  assert.equal(socket.readyState, WebSocket.OPEN);
  const closed = once(socket, "close");
  assert.equal((await post("/disconnect", {}, body.token)).status, 200);
  await closed;
  assert.equal((await post("/renew", {}, body.token)).status, 401);
});

test("未配置 sources 时不注入标记、不允许路由审批、枚举和停机", async (t) => {
  const { origin, post, authorize, approve, engine } = await fixture(t, null);
  assert.ok(!(await (await fetch(origin)).text()).includes(marker));
  assert.equal((await post("/authorize", { challenge: "ABCDEF12", route: monitor })).status, 400);
  const token = await authorize();
  assert.equal(approve.mock.callCount(), 1);
  assert.equal(approve.mock.calls[0].arguments.length, 2);
  assert.equal((await post("/sources", {})).status, 404);
  assert.equal((await post("/stop", stopBody, token)).status, 404);
  assert.equal(engine.stop.mock.callCount(), 0);
});

test("GUI 只接受同源空对象枚举，无需授权或运行中的会话", async (t) => {
  const device = {
    id: inputId,
    label: "测试",
    kind: "audiooutput",
    roles: ["console"],
    reasonCode: null,
    probe: { supported: false, current: null, currentError: null },
  };
  const sources = t.mock.fn(async () => [{ ...device, path: "private", probe: { ...device.probe, token: "private" } }]);
  const { post, origin, engine } = await fixture(t, sources);
  assert.ok((await (await fetch(origin)).text()).includes(marker));
  for (const [headers, status] of [
    [{ Host: "localhost" }, 403],
    [{ Origin: "null" }, 403],
    [{ "Sec-Fetch-Site": "cross-site" }, 403],
    [{ "Content-Type": "text/plain" }, 415],
  ]) {
    assert.equal((await post("/sources", {}, null, headers)).status, status);
  }
  for (const body of [[], null, { token: "private" }, { extra: true }])
    assert.equal((await post("/sources", body)).status, 400);
  assert.deepEqual(await post("/sources", {}), { status: 200, body: [device] });
  assert.equal(sources.mock.callCount(), 1);
  assert.deepEqual(sources.mock.calls[0].arguments, []);
  assert.equal(engine.snapshot.mock.callCount(), 0);
});

test("设备探测互斥，失败后释放且不回显错误，速率限制独立于审批", async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const sources = t.mock.fn(async () => []);
  sources.mock.mockImplementationOnce(async () => {
    entered.resolve();
    await gate.promise;
    throw Error("private/path/token");
  });
  const { post, authorize } = await fixture(t, sources);
  const first = post("/sources", {});
  await entered.promise;
  assert.equal((await post("/sources", {})).status, 429);
  gate.resolve();
  assert.deepEqual(await first, { status: 500, body: { reasonCode: "INCOMPLETE_SESSION" } });
  for (let i = 1; i < 10; i++) assert.equal((await post("/sources", {})).status, 200);
  assert.equal((await post("/sources", {})).status, 429);
  assert.equal(sources.mock.callCount(), 10);
  await authorize();
});

test("审批保留旧参数数量，透传合法路由并保留挑战码防重放", async (t) => {
  const { authorize, approve, post } = await fixture(t);
  await authorize();
  assert.equal(approve.mock.calls[0].arguments.length, 2);
  for (const route of [
    monitor,
    loopback,
    { ...loopback, micGainDb: -24 },
    { ...loopback, micGainDb: 12 },
    { ...loopback, outputId: null, micId: null, micGainDb: 0 },
    { ...loopback, micId: null, micGainDb: 0, takeover: true },
  ]) {
    await authorize(route);
    const args = approve.mock.calls.at(-1).arguments;
    assert.equal(args.length, 3);
    assert.ok(args[1] instanceof AbortSignal);
    assert.deepEqual(args[2], route);
  }
  assert.equal((await post("/authorize", { challenge: "00000001", route: monitor })).status, 403);
});

test("路由字段、端点格式与增益严格校验，重复端点单独报告", async (t) => {
  const invalid = [
    null,
    [],
    { ...monitor, kind: "unknown" },
    { ...monitor, micId: null },
    { ...monitor, outputId: null },
    { ...monitor, inputId: inputId.toUpperCase() },
    { ...loopback, outputId: "" },
    { ...loopback, micId: "a" },
    { ...loopback, micId: null },
    { ...loopback, micId: undefined },
    { ...loopback, extra: 1 },
    { ...loopback, takeover: true },
    { ...loopback, micGainDb: 0, takeover: true },
    { ...loopback, outputId: null, micId: null, micGainDb: 0, takeover: true },
    { ...loopback, takeover: false },
    { ...loopback, takeover: "true" },
    { ...loopback, takeover: 1 },
    { ...loopback, outputId: null, takeover: true },
    { ...loopback, takeOver: true },
    ...[-24.5, 12.5, 0.25, "0", null].map((micGainDb) => ({ ...loopback, micGainDb })),
  ];
  // 每组服务只触发至多五次审批失败，以免命中原有防重试限制。
  while (invalid.length) {
    const { post, approve } = await fixture(t);
    for (const route of invalid.splice(0, 5))
      assert.equal((await post("/authorize", { challenge: "AAAABBBB", route })).status, 400);
    assert.equal(approve.mock.callCount(), 0);
  }
  const { post, approve } = await fixture(t);
  for (const route of [
    { ...monitor, outputId: inputId },
    { ...loopback, micId: inputId },
    { ...loopback, micId: outputId },
    { ...loopback, outputId: inputId },
  ]) {
    assert.deepEqual(await post("/authorize", { challenge: "AAAABBBB", route }), {
      status: 422,
      body: { reasonCode: "ROUTE_CYCLE" },
    });
  }
  assert.equal(approve.mock.callCount(), 0);
});

test("停机校验身份、精确字段、代次和录音状态，失败不撤权", async (t) => {
  const { post, authorize, engine, snapshot } = await fixture(t);
  const token = await authorize();
  assert.equal((await post("/stop", stopBody)).status, 401);
  for (const body of [{}, { ...stopBody, extra: 1 }, { ...stopBody, epoch: "2" }])
    assert.equal((await post("/stop", body, token)).status, 400);
  assert.equal((await post("/stop", { ...stopBody, sessionId: "s2" }, token)).status, 403);
  assert.equal((await post("/stop", { ...stopBody, epoch: 3 }, token)).status, 409);
  for (const recording of ["arming", "active", "paused", "finalizing"]) {
    snapshot.recording = recording;
    assert.equal((await post("/stop", stopBody, token)).status, 409);
  }
  assert.equal(engine.stop.mock.callCount(), 0);
  snapshot.recording = "off";
  engine.stop.mock.mockImplementationOnce(async () => ({ state: "running" }));
  assert.equal((await post("/stop", stopBody, token)).status, 409);
  assert.equal((await post("/disconnect", {}, token)).status, 200);
});

test("成功停机仅撤销原会话所有令牌和订阅，保留并行新会话", { timeout: 5000 }, async (t) => {
  const { post, authorize, subscribe, engine, snapshot } = await fixture(t);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  engine.stop.mock.mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  });
  const tokens = [await authorize(), await authorize(monitor)];
  const sockets = await Promise.all(tokens.map(subscribe));
  const closed = sockets.map((ws) => once(ws, "close"));
  const stopping = post("/stop", stopBody, tokens[0]);
  await entered.promise;
  assert.deepEqual(engine.stop.mock.calls[0].arguments, ["s1", 2]);
  snapshot.sessionId = "s2";
  const next = await authorize();
  const live = await subscribe(next);
  gate.resolve({ state: "idle", path: "private", token: "private" });
  assert.deepEqual(await stopping, { status: 200, body: { state: "idle" } });
  await Promise.all(closed);
  for (const token of tokens) assert.equal((await post("/disconnect", {}, token)).status, 401);
  assert.equal(live.readyState, WebSocket.OPEN);
  assert.equal((await post("/disconnect", {}, next)).status, 200);
});
