import assert from "node:assert/strict";
import { test } from "node:test";
import { checkChange, checkStatus, checkWatch, project } from "../../scripts/live/native-cli-check.mjs";

// 仅用内存夹具，帧位置跨过 JS 安全整数上限。
const at = (n) => String(2n ** 53n + BigInt(n));
const initial = {
  sessionId: "private-session",
  outputId: "private-endpoint",
  inputId: null,
  mode: "silence",
  state: "running",
  emergency: false,
  epoch: 7,
  revision: 12,
  sequence: 22,
  callbacks: 100,
  frame: at(0),
  params: { "input.gainDb": 0 },
};
const patch = { "input.gainDb": -3 };
const events = ["applied", "applied", "applied", "applied", "emergency", "state"].map((kind, i) => {
  const revision = initial.revision + Math.min(i + 1, 4);
  const frame = at(i + 1);
  const receipt = { epoch: 7, revision, status: "applied", appliedFrame: frame };
  const payload =
    kind === "state"
      ? { state: "idle" }
      : kind === "emergency"
        ? { ...receipt, emergency: true }
        : { ...receipt, requestId: `request_${i}`, effectiveValues: patch };
  return { kind, epoch: 7, revision, sequence: initial.sequence + i + 1, frame, payload };
});
const after = { ...initial, sequence: 23, revision: 13, frame: at(1), params: patch };
const final = { ...after, sequence: 28, revision: 16, frame: at(6), state: "idle", emergency: true };

test("允许心跳前进，拒绝其他宿主、引擎、会话或过期快照", () => {
  const status = {
    serverPid: process.pid,
    enginePid: 42,
    active: true,
    epoch: 7,
    revision: 12,
    routeState: "silence",
    activeOutput: initial.outputId,
    presetRevision: null,
    muteReasons: ["SILENCE_MODE"],
    snapshot: initial,
  };
  const verify = (changes) =>
    checkStatus({ ...status, ...changes }, initial, { ...initial, callbacks: 101, frame: at(2) }, 42);
  verify({});
  for (const changes of [
    { serverPid: -1 },
    { enginePid: 43 },
    { revision: 13 },
    { snapshot: { ...initial, sessionId: "other" } },
    { snapshot: { ...initial, frame: at(-1) } },
    { snapshot: { ...initial, frame: at(3) } },
  ]) {
    assert.throws(() => verify(changes));
  }
});

test("生效必须匹配请求、帧、版本、值和主进程事件", () => {
  const event = events[0];
  const verify = (changes) => checkChange(initial, after, event, { ...event.payload, ...changes }, patch, "request_0");
  verify({});
  for (const changes of [
    { status: "accepted" },
    { epoch: 8 },
    { revision: 14 },
    { requestId: "other" },
    { appliedFrame: at(0) },
    { appliedFrame: Number(at(1)) },
    { effectiveValues: initial.params },
  ]) {
    assert.throws(() => verify(changes));
  }
  assert.throws(() => checkChange(initial, { ...after, params: initial.params }, event, event.payload, patch));
});

test("紧急静音单独推进事件序号，不能虚增参数版本", () => {
  const before = { ...after, revision: 16, sequence: 26, frame: at(4) };
  const muted = { ...before, emergency: true, sequence: 27, frame: at(5) };
  const event = events[4];
  checkChange(before, muted, event, event.payload, null);
  assert.throws(() => checkChange(before, { ...muted, revision: 17 }, event, event.payload, null));
});

test("watch 逐事件比对，拒绝缺失、顺序错误、重复请求及停止帧不符", () => {
  checkWatch(events, structuredClone(events), initial, final);
  assert.throws(() => checkWatch(events, events.slice(1), initial, final));
  assert.throws(() => checkWatch(events, events.toReversed(), initial, final));
  assert.throws(() => checkWatch(events, events, initial, { ...final, frame: at(7) }));
  const copy = structuredClone(events);
  copy[1].payload.requestId = copy[0].payload.requestId;
  assert.throws(() => checkWatch(copy, copy, initial, final));
});

test("脱敏投影仅保留数值、既定枚举与允许的参数", () => {
  const payload = { ...events[0].payload, requestId: "private", effectiveValues: { ...patch, private: 3 } };
  const evidence = project({ ...initial, payload, label: "private", kind: "private", pcm: [1] }, Object.keys(patch));
  assert.doesNotMatch(JSON.stringify(evidence), /private|pcm|requestId|sessionId|outputId/);
  assert.deepEqual(evidence.receipt.values, patch);
  assert.equal(evidence.receipt.appliedFrame, at(1));
});
