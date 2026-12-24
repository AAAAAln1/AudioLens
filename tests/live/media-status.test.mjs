import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { createInterface } from "node:readline";
import test from "node:test";
import { startIpc } from "../../scripts/live/native-ipc.mjs";
import { diagnose, fromNativeSnapshot } from "../../src/core/live/diagnostics.ts";

const media = {
  version: 1,
  source: "file",
  state: "playing",
  position: "120",
  duration: "960",
  appliedFrame: "9007199254740993",
  loop: false,
  underruns: 2,
  outputSuppressed: false,
  error: null,
};
const base = {
  state: "running",
  mode: "playback",
  inputId: null,
  outputId: "private-output",
  sessionId: "private-session",
  epoch: 1,
  revision: 7,
  params: { mute: 0, send0: 100 },
  emergency: false,
  recording: "off",
  rate: 48000,
  callbacks: 10,
  periodFrames: 480,
  bufferFrames: 960,
  levels: [
    [0.5, 0, 1, 0],
    [0.25, 0, 1, 0],
    [0.1, 0, 1, 0],
  ],
  playback: media,
};

// 仅通过随机本机管道读取内存快照。宿主没有控制、文件或设备接口。
async function fixture(t) {
  let current = base;
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomUUID()}`;
  const host = { pid: 42, engine: { snapshot: () => current } };
  const server = await startIpc({ host, pipe });
  const socket = net.createConnection(pipe);
  t.after(async () => {
    socket.destroy();
    await server.close();
  });
  await once(socket, "connect");
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  return async (snapshot, op = "status") => {
    current = snapshot;
    const id = randomUUID();
    socket.write(JSON.stringify({ id, op }) + "\n");
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    return reply.data;
  };
}

test("F33 / OUT05 状态与诊断对齐 N，复测不保留旧原因", { timeout: 10000 }, async (t) => {
  const read = await fixture(t);
  for (const [changes, reasons] of [
    [{ state: "paused" }, ["PAUSED"]],
    [{ state: "ended", position: media.duration }, ["ENDED"]],
    [{ state: "faulted", error: "OVERLOAD" }, ["OVERLOAD"]],
    [{ state: "faulted", error: "INCOMPLETE_SESSION" }, ["INCOMPLETE_SESSION"]],
    [{ source: "demo", outputSuppressed: true }, ["OUTPUT_SUPPRESSED"]],
    [{}, []],
  ]) {
    const snapshot = { ...base, playback: { ...media, ...changes } };
    const before = structuredClone(snapshot);
    const status = await read(snapshot);
    assert.equal(status.active, true);
    assert.equal(status.routeState, "playback");
    assert.deepEqual(status.snapshot, before);
    assert.deepEqual(status.muteReasons, reasons);
    const { report, preview } = await read(snapshot, "diagnose");
    for (const result of [report, status.diagnostics]) {
      assert.deepEqual(result, diagnose(fromNativeSnapshot(before, result.observedAt)));
      assert.equal(result.firstIssue?.reasonCode, reasons[0]);
    }
    assert.deepEqual(JSON.parse(preview), report);
    assert.doesNotMatch(preview, /private-|9007199254740993/);
    assert.deepEqual(snapshot, before);
  }
});

test("保留原状态与应急原因，数字零不当成设备静音", { timeout: 10000 }, async (t) => {
  const read = await fixture(t);
  const { levels, playback, ...rest } = base;
  const silent = { ...rest, mode: "silence" };
  assert.deepEqual((await read(silent)).muteReasons, ["SILENCE_MODE"]);
  const empty = { ...playback, source: "none", state: "empty", position: "0", duration: "0" };
  assert.deepEqual((await read({ ...silent, playback: empty })).muteReasons, ["SILENCE_MODE", "NO_SOURCE"]);
  const muted = await read({
    ...base,
    emergency: true,
    params: { mute: 1, send0: 0 },
    playback: { ...media, state: "paused", outputSuppressed: true },
  });
  assert.deepEqual(muted.muteReasons, ["EMERGENCY", "CHANNEL_MUTED", "PAUSED", "NO_SEND", "OUTPUT_SUPPRESSED"]);
  assert.equal(muted.diagnostics.firstIssue.reasonCode, "PAUSED");
  const quiet = await read({ ...base, levels: levels.map(() => [0, 0, 0, 0]) });
  assert.deepEqual(quiet.muteReasons, []);
  assert.equal(quiet.diagnostics.firstIssue.reasonCode, "SILENCE");
  assert.equal(quiet.diagnostics.hops.at(-1).state, "unknown");
});

test("只投影播放协议字段，不回传媒体元数据或任意错误文本", { timeout: 10000 }, async (t) => {
  const read = await fixture(t);
  const snapshot = { ...base, playback: { ...media, state: "faulted", path: "PRIVATE.wav", error: "PRIVATE decoder" } };
  const status = await read(snapshot);
  assert.deepEqual(status.muteReasons, ["PLAYBACK_FAULT"]);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE/);
  assert.doesNotMatch(JSON.stringify(await read(snapshot, "diagnose")), /PRIVATE/);
});
