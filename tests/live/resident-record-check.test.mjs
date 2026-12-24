import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import {
  checkPaused,
  checkReceipt,
  checkSilence,
  checkTimeline,
  developmentDist,
  summary,
  webCommand,
} from "../../scripts/live/resident-record-check.mjs";

const takeId = `take-${"a".repeat(32)}`;
const active = {
  epoch: 1,
  revision: 3,
  frame: "105",
  recordingVersion: 1,
  sessionId: "session",
  recording: "active",
  recordingInfo: { id: takeId, frames: "5", failure: null },
};
const paused = {
  ...active,
  recording: "paused",
  recordingVersion: 2,
  frame: "111",
  callbacks: 10,
  recordingInfo: { ...active.recordingInfo, frames: "10" },
};

test("仅允许显式开发模式和产品目录，不接受监听参数", () => {
  const args = ["--development", "--dist", "dist-product"];
  assert.equal(developmentDist(args), resolve("dist-product"));
  for (const invalid of [[], args.slice(1), args.slice(0, 2), [...args, "--input", "mic"], [...args.slice(0, 2), ""]]) {
    assert.throws(() => developmentDist(invalid));
  }
});

test("网页命令绑定两个版本，暂停无核对码，恢复使用独立请求号", () => {
  const pause = webCommand(active, "pauseRecording");
  const resume = webCommand(paused, "resumeRecording", "ABCD1234");
  assert.equal(pause.version, 1);
  assert.equal(pause.sessionId, active.sessionId);
  assert.equal(pause.epoch, 1);
  assert.equal(pause.baseRevision, 3);
  assert.deepEqual(pause.args, { recordingVersion: 1 });
  assert.deepEqual(resume.args, { recordingVersion: 2, challenge: "ABCD1234" });
  assert.notEqual(pause.requestId, resume.requestId);
});

test("暂停回执必须对应同一录音、实际应用帧和唯一版本递增", () => {
  const receipt = {
    status: "applied",
    requestId: "pause",
    epoch: 1,
    revision: 3,
    appliedFrame: "110",
    recordingVersion: 2,
    effectiveValues: { recording: "paused", takeId, frames: "10" },
  };
  const verify = (patch) => checkReceipt(active, paused, { ...receipt, ...patch }, "pause", "paused");
  verify({});
  for (const patch of [
    { status: "accepted" },
    { recordingVersion: 1 },
    { revision: 4 },
    { appliedFrame: "104" },
    { appliedFrame: "112" },
    { appliedFrame: "0110" },
    { appliedFrame: "18446744073709551616" },
    { requestId: "another" },
    { effectiveValues: { ...receipt.effectiveValues, takeId: "../other" } },
    { effectiveValues: { ...receipt.effectiveValues, frames: "11" } },
  ])
    assert.throws(() => verify(patch));
});

test("暂停时必须同时观察到回调和图时钟推进，录音帧不变", () => {
  const last = { ...paused, frame: "120", callbacks: 11 };
  checkPaused(paused, last);
  for (const patch of [{ frame: "111" }, { callbacks: 10 }, { recordingInfo: { id: takeId, frames: "11" } }]) {
    assert.throws(() => checkPaused(paused, { ...last, ...patch }));
  }
});

test("逐轨核对静音摘要，拒绝缺轨、错帧和单个非零样本", () => {
  const rate = 48000;
  const frames = "8193";
  const samples = Buffer.alloc(8193 * 8);
  const digest = () => createHash("sha256").update(samples).digest("hex");
  const tracks = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"].map((id) => ({ id, frames, rate, pcm: digest() }));
  const take = { format: "audiolens-native-pcm-v1", tracks, frames, rate };
  checkSilence(take, rate, frames);
  assert.throws(() => checkSilence({ ...take, tracks: tracks.slice(1) }, rate, frames));
  assert.throws(() => checkSilence(take, rate, "8192"));
  samples.writeFloatLE(0.01, samples.length - 4);
  tracks[5].pcm = digest();
  assert.throws(() => checkSilence(take, rate, frames));
});

test("磁盘事件与回执逐帧一致，暂停区间不计入总帧", () => {
  const receipt = (appliedFrame, frames) => ({ appliedFrame, effectiveValues: { frames } });
  const receipts = {
    start: receipt("100", "0"),
    patch: receipt("105"),
    pause: receipt("110", "10"),
    resume: receipt("120", "10"),
    emergency: receipt("125"),
    stop: receipt("130", "20"),
  };
  const rows = ["record", "patch", "pause", "resume", "emergency", "stop"].map((kind, i) => ({
    kind,
    frame: Object.values(receipts)[i].appliedFrame,
    sessionFrame: ["0", "5", "10", "10", "15", "20"][i],
    data: kind === "patch" ? { "input.gainDb": -3 } : null,
  }));
  assert.equal(checkTimeline(rows, receipts).length, 6);
  assert.throws(() => checkTimeline([...rows, rows[5]], receipts));
  assert.throws(() => checkTimeline(rows, { ...receipts, stop: receipt("130", "30") }));
  assert.throws(() => checkTimeline(rows, { ...receipts, emergency: receipt("124") }));
  rows[1].data["input.gainDb"] = -2;
  assert.throws(() => checkTimeline(rows, receipts));
});

test("诊断只输出固定字段，拒绝凭据、端点和任意文本", () => {
  const data = { ...paused, token: "secret", requestId: "secret", challenge: "ABCDEF12", outputId: "private" };
  assert.deepEqual(summary(data), {
    epoch: 1,
    revision: 3,
    callbacks: 10,
    frame: "111",
    recording: "paused",
    recordingVersion: 2,
    frames: "10",
  });
  assert.deepEqual(summary({ recording: "private", recordingInfo: { frames: "private" } }), {});
});
