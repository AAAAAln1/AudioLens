import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PublishedSession } from "../../scripts/live/native-bridge.mjs";
import { terminalApproval } from "../../scripts/live/native-host.mjs";
import { recordingGate, terminalRecordApproval } from "../../scripts/live/native-recording.mjs";

const challenge = "AB1234CD";
const takeId = `take-${"a".repeat(32)}`;
const signal = () => new AbortController().signal;
const initial = {
  state: "running",
  sessionId: "silence-only",
  epoch: 1,
  mode: "silence",
  channelId: "main",
  inputId: null,
  outputId: "anon",
  rate: 48000,
  revision: 0,
  callbacks: 2,
  periodFrames: 480,
  bufferFrames: 960,
  emergency: false,
  frame: "960",
  params: { bass: 0 },
  recording: "off",
  canRecord: true,
  recordingVersion: 0,
  recordingInfo: null,
};
const info = {
  id: takeId,
  frames: "0",
  startFrame: "960",
  appliedFrame: "960",
  queueFrames: 0,
  capacityFrames: 96000,
  highWaterFrames: 0,
  failure: null,
};
let dir;
const statfs = fs.statfs;
before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "audiolens-gate-")));
  // 仅模拟容量，不要求运行测试的系统盘有 10 GiB 余量。
  fs.statfs = async () => ({ bavail: 16n * 1024n ** 3n, bsize: 1n });
  syncBuiltinESMExports();
});
after(async () => {
  fs.statfs = statfs;
  syncBuiltinESMExports();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

function terminal() {
  const lines = new EventEmitter();
  const prompts = [];
  const output = { write: (text) => prompts.push(text) };
  const approve = terminalRecordApproval(lines, output);
  const intent = { action: "startRecording", challenge, mode: "silence", source: "web", dir };
  const request = (patch = {}) => approve({ ...intent, ...patch }, signal());
  return { lines, prompts, approve, request, control: terminalApproval(lines, output) };
}

test("终端只接受 RECORD 与本次核对码，拒绝后补输无效", async () => {
  const { lines, prompts, request } = terminal();
  for (const answer of [challenge, "RECORD", "RECORD 00000000", `MONITOR ${challenge}`, `RECORD ${challenge} x`]) {
    const pending = request();
    lines.emit("line", answer);
    lines.emit("line", `RECORD ${challenge}`);
    assert.equal(await pending, false);
  }
  const pending = request({ action: "resumeRecording" });
  lines.emit("line", `RECORD ${challenge}`);
  assert.equal(await pending, true);
  assert.match(prompts.at(-1), /继续录音.*数字静音/);
  assert.ok(prompts.at(-1).includes(dir));
  assert.ok(prompts.at(-1).includes(`RECORD ${challenge}`));
  for (const patch of [{ action: "pauseRecording" }, { challenge: "123" }, { mode: "unknown" }]) {
    assert.equal(await request(patch), false);
  }
  assert.equal(prompts.length, 6);
});

test("控制与录音提示双向互斥，不抢占也不复用同一行输入", async () => {
  const { request, control, lines, prompts } = terminal();
  const first = control(challenge, signal());
  assert.equal(await request(), false);
  lines.emit("line", challenge);
  assert.equal(await first, true);
  const second = request();
  assert.equal(await control(challenge, signal()), false);
  lines.emit("line", `RECORD ${challenge}`);
  assert.equal(await second, true);
  assert.equal(prompts.length, 2);
});

function command(requestId = "start", operation = "startRecording", recordingVersion = 0, code = challenge) {
  return {
    version: 1,
    requestId,
    sessionId: initial.sessionId,
    epoch: 1,
    baseRevision: 0,
    operation,
    args: { recordingVersion, ...(code && { challenge: code }) },
  };
}

// 仅模拟引擎的事件和回执合约，不打开宿主、设备或录音文件。
function fixture({ approve = () => true, reply = (data) => data, publish = true } = {}) {
  const state = structuredClone(initial);
  const sent = [];
  const intents = [];
  const gate = recordingGate({
    dir,
    snapshot: () => structuredClone(state),
    approve(intent, scope) {
      intents.push(intent);
      return approve(intent, scope);
    },
    send(cmd) {
      sent.push(cmd);
      const { requestId, epoch, operation, takeId, recordingVersion } = cmd;
      const recording = {
        startRecording: "active",
        pauseRecording: "paused",
        resumeRecording: "active",
        stopRecording: "off",
      }[operation];
      const appliedFrame = String(BigInt(state.frame) + 480n);
      const start = operation === "startRecording";
      const frames = start
        ? "0"
        : String(BigInt(state.recordingInfo.frames) + (state.recording === "active" ? 480n : 0n));
      const startFrame = start ? appliedFrame : state.recordingInfo.startFrame;
      if (publish) {
        state.frame = appliedFrame;
        state.recording = recording;
        state.recordingVersion = recordingVersion + 1;
        state.recordingInfo = { ...info, id: takeId, frames, startFrame, appliedFrame };
      }
      return reply({
        status: "applied",
        requestId,
        epoch,
        revision: cmd.baseRevision,
        recordingVersion: recordingVersion + 1,
        appliedFrame,
        effectiveValues: { recording, takeId, frames },
      });
    },
  });
  const record = (cmd = command(), source = "web", scope = signal()) => gate.record(cmd, scope, source);
  return { gate, record, state, sent, intents };
}

test("超时、终端关闭、请求方断线、明确拒绝均清理监听且不下发", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const reason of ["timeout", "close", "abort", "deny"]) {
    const { lines, approve } = terminal();
    const { record, sent } = fixture({ approve });
    const client = new AbortController();
    const pending = record(command(), "web", client.signal);
    assert.equal(lines.listenerCount("line"), 1);
    if (reason === "timeout") {
      t.mock.timers.tick(89999);
      assert.equal(lines.listenerCount("line"), 1);
      t.mock.timers.tick(1);
    } else if (reason === "close") lines.emit("close");
    else if (reason === "abort") client.abort();
    else lines.emit("line", "拒绝");
    lines.emit("line", `RECORD ${challenge}`);
    await assert.rejects(pending, /PERMISSION_DENIED/);
    assert.equal(lines.listenerCount("line"), 0);
    assert.equal(lines.listenerCount("close"), 0);
    assert.deepEqual(sent, []);
  }
});

test("待批时拒绝重入与参数占号，紧急撤销后即使迟到的批准为真也无效", async () => {
  const answer = Promise.withResolvers();
  let scope;
  const { gate, record, sent, intents } = fixture({
    approve(_, pending) {
      scope = pending;
      return answer.promise;
    },
  });
  const pending = record();
  await assert.rejects(record(), /REVISION_CONFLICT/);
  await assert.rejects(record(command("second")), /DEVICE_BUSY/);
  assert.throws(() => gate.parameter("start"), /INVALID_PARAM/);
  gate.cancel();
  assert.equal(scope.aborted, true);
  answer.resolve(true);
  await assert.rejects(pending, /PERMISSION_DENIED/);
  await assert.rejects(record(command("retry")), /PERMISSION_DENIED/);
  assert.equal(intents.length, 1);
  assert.deepEqual(sent, []);
});

test("批准只绑定原会话、运行状态、能力和版本，紧急静音禁止新录音", async () => {
  for (const [patch, reason] of [
    [{ sessionId: "new" }, /PERMISSION_DENIED/],
    [{ emergency: true }, /PERMISSION_DENIED/],
    [{ state: "degraded" }, /DEVICE_LOST/],
    [{ canRecord: false }, /UNSUPPORTED/],
    [{ epoch: 2 }, /REVISION_CONFLICT/],
    [{ revision: 1 }, /REVISION_CONFLICT/],
    [{ recordingVersion: 1 }, /REVISION_CONFLICT/],
    [{ recording: "arming" }, /REVISION_CONFLICT/],
  ]) {
    const answer = Promise.withResolvers();
    const { state, record, sent, intents } = fixture({ approve: () => answer.promise });
    const pending = record();
    Object.assign(state, patch);
    answer.resolve(true);
    await assert.rejects(pending, reason);
    await assert.rejects(record(command("again")), reason);
    assert.equal(intents.length, 1);
    assert.deepEqual(sent, []);
  }
});

test("命令与参数严格白名单，拒绝上游路径、录音标识、伪批准和来源混淆", async () => {
  const { record, sent, intents, gate } = fixture();
  const cmd = command();
  for (const patch of [{ dir }, { path: join(dir, "input.wav") }, { takeId }, { approved: true }, { source: "pipe" }]) {
    await assert.rejects(record({ ...cmd, ...patch }), /INVALID_PARAM/);
    await assert.rejects(record({ ...cmd, args: { ...cmd.args, ...patch } }), /INVALID_PARAM/);
  }
  await assert.rejects(record(cmd, "unknown"), /PERMISSION_DENIED/);
  await assert.rejects(record(cmd, "pipe"), /INVALID_PARAM/);
  await assert.rejects(record({ ...cmd, args: { recordingVersion: 0 } }), /INVALID_PARAM/);
  await assert.rejects(record({ ...cmd, args: { recordingVersion: 0, challenge: "XYZ" } }), /INVALID_PARAM/);
  await assert.rejects(record({ ...cmd, operation: "constructor" }), /INVALID_PARAM/);
  gate.parameter(cmd.requestId);
  await assert.rejects(record(cmd), /INVALID_PARAM/);
  assert.deepEqual(intents, []);
  assert.deepEqual(sent, []);
});

test("同 ID 同内容只回放冻结回执；变更内容和参数复用均拒绝，审批中修改原对象无效", async () => {
  const { record, sent, intents, gate } = fixture();
  const cmd = command();
  const pending = record(cmd);
  cmd.args.challenge = "FFFFFFFF";
  cmd.args.path = dir;
  cmd.operation = "stopRecording";
  const result = await pending;
  assert.equal(await record(), result);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.effectiveValues));
  await assert.rejects(record(command("start", "startRecording", 0, "FFFFFFFF")), /INVALID_PARAM/);
  await assert.rejects(record(command("start", "stopRecording", 1, null)), /INVALID_PARAM/);
  assert.throws(() => gate.parameter("start"), /INVALID_PARAM/);
  assert.deepEqual(intents, [{ action: "startRecording", challenge, mode: "silence", source: "web", dir }]);
  const { args, ...header } = command();
  assert.match(result.effectiveValues.takeId, /^take-[0-9a-f]{32}$/);
  assert.deepEqual(sent, [
    { ...header, recordingVersion: args.recordingVersion, takeId: result.effectiveValues.takeId },
  ]);
});

test("暂停和停录无需批准，恢复需新码且沿用原录音，停止后管道开启独立新一轮", async () => {
  const { record, sent, intents, state } = fixture();
  const start = await record();
  const pause = await record(command("pause", "pauseRecording", 1, null));
  assert.equal(pause.effectiveValues.frames, "480");
  await assert.rejects(record(command("reuse", "resumeRecording", 2)), /PERMISSION_DENIED/);
  const resume = await record(command("resume", "resumeRecording", 2, "FFFFFFFF"));
  assert.equal(resume.effectiveValues.frames, "480");
  state.emergency = true;
  const stop = await record(command("stop", "stopRecording", 3, null));
  assert.equal(stop.effectiveValues.frames, "960");
  assert.ok(sent.every((cmd) => cmd.takeId === start.effectiveValues.takeId));
  assert.deepEqual(
    intents.map((i) => i.action),
    ["startRecording", "resumeRecording"],
  );
  state.emergency = false;
  const next = await record(command("next", "startRecording", 4, null), "pipe");
  assert.notEqual(next.effectiveValues.takeId, start.effectiveValues.takeId);
  assert.equal(next.effectiveValues.frames, "0");
  assert.equal(next.recordingVersion, 5);
  assert.equal(intents[2].source, "pipe");
  assert.match(intents[2].challenge, /^[A-F0-9]{8}$/);
});

test("暂停时停录抢占未完成的恢复授权，迟到输入不能恢复录音", async () => {
  const { lines, approve } = terminal();
  const { record, sent, state } = fixture({ approve });
  Object.assign(state, { recording: "paused", recordingVersion: 2, recordingInfo: { ...info, frames: "480" } });
  const resume = record(command("resume", "resumeRecording", 2));
  const stop = record(command("stop", "stopRecording", 2, null));
  lines.emit("line", `RECORD ${challenge}`);
  await assert.rejects(resume, /PERMISSION_DENIED/);
  assert.deepEqual((await stop).effectiveValues, { recording: "off", takeId, frames: "480" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].operation, "stopRecording");
});

test("缺字段、伪造回执、未发布对应状态均不能缓存为成功", async () => {
  for (const reply of [
    () => null,
    (r) => {
      delete r.effectiveValues;
      return r;
    },
    (r) => ({ ...r, path: dir }),
    (r) => ({ ...r, status: "accepted" }),
    (r) => ({ ...r, requestId: "other" }),
    (r) => ({ ...r, epoch: 2 }),
    (r) => ({ ...r, revision: 1 }),
    (r) => ({ ...r, recordingVersion: 0 }),
    (r) => ({ ...r, appliedFrame: "1000" }),
    ...[{ recording: "paused" }, { takeId: "other" }, { frames: "1" }, { frames: "00" }, { path: dir }].map(
      (patch) => (r) => ({ ...r, effectiveValues: { ...r.effectiveValues, ...patch } }),
    ),
  ]) {
    const { record, sent } = fixture({ reply });
    await assert.rejects(record(), /INCOMPLETE_SESSION/);
    await assert.rejects(record(), /REVISION_CONFLICT/);
    assert.equal(sent.length, 1);
  }
  await assert.rejects(fixture({ publish: false }).record(), /INCOMPLETE_SESSION/);
});

test("录音事件按合法路径推进，普通遥测不可切换状态，拒绝不污染快照和事件序号", () => {
  const session = new PublishedSession(initial);
  const events = [];
  session.subscribe(1, (event) => events.push(event));
  function reject(patch, event = true) {
    const before = session.snapshot();
    assert.throws(() => session.refresh({ ...before, ...patch }, event), /INCOMPLETE_SESSION/);
    assert.deepEqual(session.snapshot(), before);
  }
  function move(recording, recordingVersion, recordingInfo = info) {
    const patch = { recording, recordingVersion, recordingInfo };
    reject(patch, false);
    session.refresh({ ...session.snapshot(), ...patch }, true);
  }
  reject({ recordingInfo: info }, false);
  reject({ recording: "active", recordingVersion: 1, recordingInfo: info });
  reject({ recording: "arming", recordingVersion: 1, recordingInfo: info });
  move("arming", 0);
  reject({ recording: "active", recordingVersion: 2 });
  move("active", 1);
  reject({ recording: "off", recordingVersion: 2 });
  reject({ recordingVersion: 2 }, false);
  const progress = { ...info, frames: "480", queueFrames: 120, highWaterFrames: 240 };
  session.refresh({ ...session.snapshot(), frame: "1440", recordingInfo: progress });
  assert.equal(session.snapshot().recordingInfo.frames, "480");
  for (const patch of [
    { id: `take-${"b".repeat(32)}` },
    { startFrame: "961" },
    { appliedFrame: "961" },
    { capacityFrames: 96001 },
    { frames: "479" },
    { frames: "18446744073709551616" },
    { capacityFrames: 95999 },
    { queueFrames: 241 },
    { highWaterFrames: 96001 },
    { failure: "IO" },
    { path: dir },
  ]) {
    reject({ recordingInfo: { ...progress, ...patch } }, false);
  }
  move("paused", 2, progress);
  reject({ recordingInfo: { ...progress, frames: "481" } }, false);
  move("active", 3, progress);
  move("finalizing", 3, progress);
  move("off", 4, progress);
  move("arming", 4, { ...info, id: `take-${"c".repeat(32)}` });
  assert.deepEqual(
    events.map((e) => e.payload.recording),
    ["arming", "active", "paused", "active", "finalizing", "off", "arming"],
  );
  assert.ok(events.every((e, i) => e.kind === "recording" && e.sequence === i + 2 && e.revision === 0));
});
