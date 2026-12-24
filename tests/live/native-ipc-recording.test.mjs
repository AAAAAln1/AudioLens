import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { createInterface } from "node:readline";
import { startIpc } from "../../scripts/live/native-ipc.mjs";

const binding = { sessionId: "session-1", epoch: 2, baseRevision: 4 };
const start = { ...binding, requestId: "record_1", action: "start", recordingVersion: 0 };
const takeId = `take-${"ab".repeat(16)}`;

async function fixture(t) {
  const snapshot = {
    state: "running",
    sessionId: binding.sessionId,
    epoch: binding.epoch,
    revision: binding.baseRevision,
    mode: "silence",
    canRecord: true,
    recording: "off",
    recordingVersion: 0,
    recordingInfo: null,
    recordFreeBytes: "9007199254740993",
  };
  const engine = { snapshot: () => snapshot, record: t.mock.fn(), command: t.mock.fn() };
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomBytes(8).toString("hex")}`;
  const server = await startIpc({ host: { pid: 1234, engine }, pipe });
  t.after(() => server.close());
  const socket = net.createConnection(pipe);
  t.after(() => socket.destroy());
  await once(socket, "connect");
  const lines = createInterface({ input: socket });
  let counter = 0;
  async function send(fields = {}) {
    const id = `m${++counter}`;
    const reply = once(lines, "line", { signal: AbortSignal.timeout(3000) });
    socket.write(JSON.stringify({ id, op: "record", ...fields }) + "\n");
    const [line] = await reply;
    const message = JSON.parse(line);
    assert.equal(message.id, id);
    return message;
  }
  return { engine, snapshot, send, socket };
}

test("录音状态只读且仅公开协议字段，能力取决于快照及宿主接口", async (t) => {
  const { engine, snapshot, send } = await fixture(t);
  const info = {
    id: takeId,
    frames: "480",
    startFrame: "0",
    appliedFrame: "480",
    queueFrames: 0,
    capacityFrames: 960,
    highWaterFrames: 480,
    failure: null,
  };
  snapshot.recording = "active";
  snapshot.recordingVersion = 1;
  snapshot.path = "private";
  snapshot.recordingInfo = { ...info, path: "private" };
  assert.deepEqual((await send({ action: "status" })).data, {
    state: "active",
    mode: "silence",
    supported: true,
    recordingVersion: 1,
    recordingInfo: info,
    recordFreeBytes: snapshot.recordFreeBytes,
  });
  snapshot.canRecord = false;
  assert.equal((await send()).data.supported, false);
  assert.equal((await send(start)).error.code, "UNSUPPORTED");
  assert.equal(engine.record.mock.callCount(), 0);
  snapshot.canRecord = true;
  delete engine.record;
  assert.equal((await send()).data.supported, false);
  assert.equal((await send(start)).error.code, "UNSUPPORTED");
});

test("四种录音操作仅传录音版本，原样保留宿主回执和显式重复请求", async (t) => {
  const { engine, snapshot, send } = await fixture(t);
  const actions = ["start", "pause", "resume", "stop"];
  const states = ["active", "paused", "active", "off"];
  for (const [recordingVersion, action] of actions.entries()) {
    const requestId = `record_${action}`;
    const fields = { ...binding, action, requestId, recordingVersion };
    const receipt = {
      status: "applied",
      requestId,
      epoch: binding.epoch,
      revision: binding.baseRevision,
      recordingVersion: recordingVersion + 1,
      appliedFrame: "960",
      effectiveValues: { recording: states[recordingVersion], frames: "480", takeId },
    };
    engine.record.mock.mockImplementation(async () => receipt);
    assert.deepEqual((await send(fields)).data, receipt);
    snapshot.recordingVersion++;
    snapshot.recording = states[recordingVersion];
    if (action === "start") assert.deepEqual((await send(fields)).data, receipt);
    const [command, signal, source] = engine.record.mock.calls.at(-1).arguments;
    assert.deepEqual(command, {
      version: 1,
      operation: `${action}Recording`,
      ...binding,
      requestId,
      args: { recordingVersion },
    });
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.equal(source, "pipe");
  }
  assert.equal(engine.record.mock.callCount(), 5);
  assert.equal(engine.command.mock.callCount(), 0);
});

test("拒绝缺字段、非法版本、客户端确认码及普通命令绕行", async (t) => {
  const { engine, send } = await fixture(t);
  for (const key of Object.keys(start)) {
    assert.equal((await send({ ...start, [key]: undefined })).error.code, "INVALID_PARAM");
  }
  for (const override of [
    { action: "restart" },
    { action: "status" },
    { action: null },
    { sessionId: " " },
    { requestId: "../bad" },
    { requestId: "x".repeat(81) },
    { epoch: 0 },
    { baseRevision: -1 },
    { recordingVersion: 0.5 },
    { recordingVersion: Number.MAX_SAFE_INTEGER },
    { recordingVersion: "0" },
    { challenge: "ABCD1234" },
    { args: { recordingVersion: 0 } },
    { path: "private" },
  ]) {
    assert.equal((await send({ ...start, ...override })).error.code, "INVALID_PARAM");
  }
  for (const operation of ["startRecording", "pauseRecording", "resumeRecording", "stopRecording"]) {
    const command = { version: 1, operation, ...binding, requestId: "r", args: { recordingVersion: 0 } };
    assert.equal((await send({ op: "command", command })).error.code, "INVALID_PARAM");
  }
  assert.equal(engine.command.mock.callCount(), 0);
  assert.equal(engine.record.mock.callCount(), 0);
});

test("宿主拒绝或超时不自动重试", async (t) => {
  const { engine, send } = await fixture(t);
  engine.record.mock.mockImplementation(() => ({ status: "rejected", reasonCode: "APPROVAL_REQUIRED" }));
  assert.equal((await send(start)).error.code, "APPROVAL_REQUIRED");
  engine.record.mock.mockImplementation(() => {
    throw Error("TIMEOUT");
  });
  assert.equal((await send({ ...start, requestId: "r2" })).error.code, "TIMEOUT");
  assert.equal(engine.record.mock.callCount(), 2);
});

test("等待本机确认时断开管道会撤销等待且不重放", { timeout: 5000 }, async (t) => {
  const { engine, socket } = await fixture(t);
  const waiting = Promise.withResolvers();
  engine.record.mock.mockImplementation(async (_, signal) => {
    waiting.resolve(signal);
    await once(signal, "abort");
    throw Error("PERMISSION_DENIED");
  });
  socket.write(JSON.stringify({ id: "disconnect", op: "record", ...start }) + "\n");
  const signal = await waiting.promise;
  assert.equal(signal.aborted, false);
  const aborted = once(signal, "abort");
  socket.destroy();
  await aborted;
  assert.equal(signal.aborted, true);
  assert.equal(engine.record.mock.callCount(), 1);
});
