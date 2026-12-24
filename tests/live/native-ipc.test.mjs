import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { startIpc } from "../../scripts/live/native-ipc.mjs";

function fixture() {
  let opened = false;
  let pid;
  let sequence = 1;
  let revision = 0;
  const params = { bass: 0, "input.gainDb": 0 };
  const listeners = new Map();
  const emit = (kind, payload, extra = {}) => {
    sequence++;
    const event = { sequence, epoch: 1, revision, frame: String(sequence * 480), kind, payload, ...extra };
    for (const send of listeners.keys()) send(event);
    return event;
  };
  const snapshot = () => ({
    state: "running",
    sessionId: "s1",
    epoch: 1,
    revision,
    sequence,
    mode: "silence",
    recording: "off",
    channelId: "main",
    inputId: null,
    outputId: "ab".repeat(32),
    rate: 48000,
    periodFrames: 480,
    bufferFrames: 960,
    callbacks: sequence,
    emergency: false,
    frame: String(sequence * 480),
    params: { ...params },
  });
  const engine = {
    snapshot: () => {
      if (!opened) throw Error("DEVICE_LOST");
      return snapshot();
    },
    capabilities: async () => ({ bass: { supported: true, range: [-12, 12, 0.1], backend: "wasapi" } }),
    devices: async () => [{ id: "ab".repeat(32), label: "", kind: "audiooutput" }],
    command: async (command) => {
      if (command.requestId === "conflict") return { status: "rejected", reasonCode: "REVISION_CONFLICT" };
      if (command.requestId === "broken") throw Error("DEVICE_LOST");
      for (const edit of command.args.edits) params[edit.param] = edit.value;
      revision++;
      emit("applied", {
        status: "applied",
        requestId: command.requestId,
        epoch: 1,
        revision,
        appliedFrame: String(sequence * 480 + 480),
        effectiveValues: Object.fromEntries(command.args.edits.map((e) => [e.param, e.value])),
      });
      return { status: "accepted", requestId: command.requestId, epoch: 1, baseRevision: command.baseRevision };
    },
    emergency: async () => {
      const event = emit("emergency", { status: "applied", emergency: true, appliedFrame: String(sequence * 480) });
      revision = event.revision;
      return event.payload;
    },
    undo: async () => {
      revision++;
      const receipt = {
        status: "applied",
        requestId: "u_test",
        epoch: 1,
        revision,
        appliedFrame: String(sequence * 480 + 240),
        effectiveValues: { bass: 0 },
      };
      emit("applied", receipt);
      return receipt;
    },
    subscribe: (after, send) => {
      if (sequence > after) send(snapshotEvent(after));
      listeners.set(send, true);
      return () => listeners.delete(send);
    },
  };
  function snapshotEvent(after) {
    return { sequence: after + 1, epoch: 1, revision, frame: "960", kind: "snapshot", payload: snapshot() };
  }
  const host = {
    get pid() {
      return pid;
    },
    async openDirect() {
      opened = true;
      pid = 4321;
    },
    async stopEngine() {
      opened = false;
      pid = undefined;
      return { state: "idle", exitCode: 0 };
    },
    engine,
  };
  return { host, params };
}

function client(pipe) {
  const socket = net.createConnection(pipe);
  socket.setEncoding("utf8");
  const messages = [];
  const waiters = [];
  let buffer = "";
  let counter = 0;
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const index = waiters.findIndex((w) => w.pred(message));
      if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
      else messages.push(message);
    }
  });
  const next = (pred = () => true) => {
    const index = messages.findIndex(pred);
    if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("等待管道响应超时")), 3000);
      waiters.push({
        pred,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  };
  const raw = (text) => socket.write(text);
  const send = (op, fields = {}) => {
    const id = `t${++counter}`;
    raw(JSON.stringify({ id, op, ...fields }) + "\n");
    return id;
  };
  const reply = (id) => next((m) => m.id === id);
  return { socket, raw, send, reply, next, messages };
}

test("命名管道支持状态、显式开流、事务、拒绝映射、诊断、订阅、撤销和停流", async (t) => {
  const { host } = fixture();
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomBytes(8).toString("hex")}`;
  const server = await startIpc({
    host,
    origin: "http://127.0.0.1:5286",
    pipe,
    diagnose: async () => ({ report: { surface: "N", firstIssue: null }, preview: '{"surface":"N"}' }),
  });
  t.after(() => server.close());
  const c = client(pipe);
  await once(c.socket, "connect");
  t.after(() => c.socket.destroy());

  let id = c.send("hello");
  let r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.protocol, 1);
  assert.equal(r.data.active, false);

  id = c.send("status");
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.active, false);
  assert.equal(r.data.enginePid, null);
  assert.equal("snapshot" in r.data, false);

  id = c.send("capabilities");
  r = await c.reply(id);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "DEVICE_LOST");
  assert.ok(r.error.message.length > 0);

  id = c.send("open");
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.snapshot.state, "running");

  id = c.send("status");
  r = await c.reply(id);
  assert.equal(r.data.active, true);
  assert.equal(r.data.enginePid, 4321);
  assert.equal(r.data.snapshot.sessionId, "s1");
  assert.equal(r.data.revision, 0);
  assert.equal(r.data.epoch, 1);
  assert.equal(r.data.activeOutput, r.data.snapshot.outputId);
  assert.equal(r.data.desiredOutput, null);
  assert.equal(r.data.presetRevision, null);
  assert.equal(r.data.diagnostics.surface, "N");
  assert.deepEqual(r.data.muteReasons, ["SILENCE_MODE"]);

  id = c.send("devices");
  r = await c.reply(id);
  assert.equal(r.data[0].id, "ab".repeat(32));

  // 订阅：after=0 取得当前快照，随后只补发 sequence > after 的真实生效事件。
  id = c.send("watch", { after: 0 });
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.protocol, 1);
  const snapshot = await c.next((m) => m.event?.kind === "snapshot");
  assert.equal(snapshot.event.payload.sessionId, "s1");
  const badWatch = c.send("watch", { after: -1 });
  assert.equal((await c.reply(badWatch)).error.code, "INVALID_PARAM");

  id = c.send("watch", { after: 1 });
  assert.equal((await c.reply(id)).ok, true);
  const command = {
    version: 1,
    requestId: "cli-1",
    sessionId: "s1",
    epoch: 1,
    baseRevision: 0,
    operation: "applyTransaction",
    args: { edits: [{ channelId: "main", param: "bass", value: 2 }] },
  };
  id = c.send("command", { command });
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.status, "accepted");
  const event = await c.next((m) => m.event?.kind === "applied");
  assert.equal(event.event.payload.requestId, "cli-1");
  assert.equal(event.event.revision, 1);

  id = c.send("command", { command: { ...command, requestId: "conflict" } });
  r = await c.reply(id);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "REVISION_CONFLICT");

  id = c.send("command", { command: { ...command, requestId: "broken" } });
  r = await c.reply(id);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "DEVICE_LOST");

  id = c.send("command", { command: "not-an-object" });
  r = await c.reply(id);
  assert.equal(r.error.code, "INVALID_PARAM");

  id = c.send("diagnose");
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.report.surface, "N");
  assert.equal(r.data.preview, '{"surface":"N"}');

  id = c.send("record", { action: "status" });
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.supported, false);
  assert.equal(r.data.state, "off");
  id = c.send("record", { action: "start" });
  assert.equal((await c.reply(id)).error.code, "UNSUPPORTED");

  id = c.send("undo", { epoch: 1, baseRevision: 0 });
  assert.equal((await c.reply(id)).error.code, "REVISION_CONFLICT");
  id = c.send("undo", { sessionId: "expired" });
  assert.equal((await c.reply(id)).error.code, "PERMISSION_DENIED");
  id = c.send("undo");
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.status, "applied");
  assert.equal(r.data.effectiveValues.bass, 0);

  id = c.send("emergency");
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.emergency, true);

  id = c.send("stop");
  r = await c.reply(id);
  assert.equal(r.ok, true);
  assert.equal(r.data.state, "idle");
  id = c.send("status");
  r = await c.reply(id);
  assert.equal(r.data.active, false);

  id = c.send("open");
  r = await c.reply(id);
  assert.equal(r.ok, true);

  id = c.send("unknown-op");
  r = await c.reply(id);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "INVALID_PARAM");
});

test("畸形行、非法 ID、超长行和并发请求互不破坏分帧", async (t) => {
  const { host } = fixture();
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomBytes(8).toString("hex")}`;
  const server = await startIpc({ host, pipe });
  t.after(() => server.close());
  const c = client(pipe);
  await once(c.socket, "connect");
  t.after(() => c.socket.destroy());

  c.raw("{bad json}\n");
  const first = await c.next((m) => m.id === null);
  assert.equal(first.error.code, "INVALID_PARAM");
  c.raw(Buffer.from([0xc0, 0x80, 10]));
  assert.equal((await c.next()).error.code, "INVALID_PARAM");

  c.raw(JSON.stringify({ id: "bad id", op: "status" }) + "\n");
  const second = await c.next((m) => m.id === null);
  assert.equal(second.error.code, "INVALID_PARAM");

  let id = c.send("open");
  assert.equal((await c.reply(id)).ok, true);

  // 多个在途请求各自按 id 关联，不因并发交叉响应。
  const ids = Array.from({ length: 8 }, () => c.send("status"));
  const responses = await Promise.all(ids.map((v) => c.reply(v)));
  for (const [i, response] of responses.entries()) {
    assert.equal(response.id, ids[i]);
    assert.equal(response.ok, true);
    assert.equal(response.data.snapshot.sessionId, "s1");
  }

  // 超长且无换行的内容会断开连接。
  const other = client(pipe);
  await once(other.socket, "connect");
  const before = host.engine.snapshot();
  // Windows 强制断管可先收到 EPIPE。仍须实际观察到 close，不能把任意错误当作通过。
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("超长帧连接仍未关闭")), 3000);
    other.socket.on("error", (e) => {
      if (e.code !== "EPIPE") reject(e);
    });
    other.socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  other.raw("x".repeat(140_000));
  await closed;
  assert.equal(other.socket.destroyed, true);
  assert.deepEqual(other.messages, []);
  assert.deepEqual(host.engine.snapshot(), before);

  id = c.send("hello");
  assert.equal((await c.reply(id)).ok, true);
});

test("拒绝非本机命名管道和无结果的停止回执", async (t) => {
  for (const pipe of ["", "other", "\\\\foreign\\pipe\\AudioLens", "\\\\.\\pipe\\a\\b"]) {
    await assert.rejects(startIpc({ pipe }), /命名管道路径无效/);
  }
  const { host } = fixture();
  host.stopEngine = async () => ({ exitCode: 1 });
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomBytes(8).toString("hex")}`;
  const server = await startIpc({ host, pipe });
  t.after(() => server.close());
  const c = client(pipe);
  await once(c.socket, "connect");
  t.after(() => c.socket.destroy());
  assert.equal((await c.reply(c.send("stop"))).error.code, "INCOMPLETE_SESSION");
});
