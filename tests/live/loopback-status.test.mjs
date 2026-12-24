import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { createInterface } from "node:readline";
import test from "node:test";
import { startIpc } from "../../scripts/live/native-ipc.mjs";

test("本机管道回环状态仅报告处理路径阻断，不泄露设备信息", { timeout: 10000 }, async (t) => {
  const snapshot = {
    mode: "loopback",
    state: "running",
    inputId: "PRIVATE-source",
    outputId: "PRIVATE-source",
    outputSuppressed: true,
    micId: null,
    params: { mute: 1, send0: 0 },
    emergency: true,
    recording: "paused",
    recordingInfo: { path: "PRIVATE-file" },
    micName: "PRIVATE-label",
    sessionId: "a".repeat(32),
    channelId: "main",
    sequence: 7,
    epoch: 1,
    revision: 3,
    recordingVersion: 4,
    canRecord: true,
    rate: 48000,
    levels: [
      [0, 0],
      [0, 0],
      [0, 0],
    ],
  };
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomUUID()}`;
  const server = await startIpc({ pipe, host: { pid: 42, engine: { snapshot: () => snapshot } } });
  const socket = net.createConnection(pipe);
  t.after(async () => {
    socket.destroy();
    await server.close();
  });
  await once(socket, "connect");
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  async function read(op) {
    socket.write(JSON.stringify({ id: randomUUID(), op }) + "\n");
    const { value } = await lines.next();
    assert.doesNotMatch(value, /PRIVATE|开发隔离/);
    const reply = JSON.parse(value);
    assert.equal(reply.ok, true);
    return reply.data;
  }
  const suppressed = await read("status");
  assert.deepEqual(suppressed.muteReasons, ["EMERGENCY", "CHANNEL_MUTED", "NO_SEND", "LOOPBACK_SUPPRESSED"]);
  assert.equal(suppressed.activeOutput, null);
  assert.equal(suppressed.snapshot.inputId, suppressed.snapshot.outputId);
  assert.equal(suppressed.snapshot.recording, "paused");
  for (const key of ["sessionId", "channelId", "sequence", "recordingVersion", "canRecord"])
    assert.equal(suppressed.snapshot[key], snapshot[key]);
  assert.doesNotMatch((await read("diagnose")).preview, /麦克风|aaaa|原声已静音/);
  Object.assign(snapshot, {
    outputId: "PRIVATE-second",
    outputSuppressed: false,
    micId: "PRIVATE-mic",
    micGainDb: -6,
    emergency: false,
    params: { mute: 0, send0: 100 },
  });
  const second = await read("status");
  assert.deepEqual(second.muteReasons, []);
  assert.notEqual(second.snapshot.inputId, second.activeOutput);
  assert.equal(second.activeOutput, second.snapshot.outputId);
  assert.equal(second.diagnostics.hops.at(-1).reasonCode, "DEVICE_UNKNOWN");
  assert.match((await read("diagnose")).preview, /麦克风已开启/);
});
