import assert from "node:assert/strict";
import test from "node:test";
import { inspectRender } from "../../scripts/live/native-record.mjs";

function fixture() {
  const render = Array.from({ length: 1000 }, (_, i) => ({
    flags: 2,
    graphFrame: String(i * 480),
    frames: 480,
    padding: 576,
    enter: i * 10000,
    submitted: i * 10000 + 80,
    leave: i * 10000 + 100,
    devicePosition: i * 480,
  }));
  return {
    trace: {
      source: "wasapi-silent-four-tone-fixture",
      session: { phase: "idle" },
      input: null,
      capture: [],
      output: { current: { format: { rate: 48000 } }, bufferFrames: 1056 },
      droppedEvents: 0,
      error: null,
      frames: "480000",
      start: 0,
      end: 10000000,
      qpcHz: 1000000,
      render,
    },
    capacity: 131072,
    highWater: 480,
    frames: "480000",
    tones: [317, 613, 997, 1511],
  };
}

test("按实际周期与 QPC 换算六轨回调耗时，不将硬件回调数量当作录制帧数", () => {
  const metrics = inspectRender(fixture(), 10);
  assert.equal(metrics.highWaterMs, 10);
  assert.equal(metrics.ratio.sampleCount, 1000);
  assert.equal(metrics.ratio.p99, 0.01);
  assert.equal(metrics.frames, "480000");
});

function withQueue() {
  const data = fixture();
  data.queueBlocks = data.trace.render.map(({ graphFrame, frames }) => ({ graphFrame, n: frames, depth: frames }));
  return data;
}

test("按生产块独立计算最近秩，保留全部峰值并按峰值排列连续超限窗口", () => {
  const data = withQueue();
  for (const [start, length] of [
    [0, 25],
    [100, 52],
  ]) {
    for (let i = 0; i < length; i++) data.queueBlocks[start + i].depth = (i + 1) * 480;
  }
  data.highWater = 52 * 480;
  const { queue, highWaterMs } = inspectRender(data, 10, true);
  assert.equal(highWaterMs, 520);
  assert.equal(queue.highWaterFrame, String(151 * 480));
  assert.deepEqual(queue.depthMs, { sampleCount: 1000, p50: 10, p95: 140, p99: 420, p99_9: 510, max: 520 });
  assert.deepEqual(queue.atLeast250Ms, {
    blocks: 29,
    frames: 13920,
    audioMs: 290,
    frameShare: 0.029,
    windowCount: 2,
    worstWindows: [
      { startFrame: "59520", frames: 13440, peakMs: 520, peakFrame: "72480", audioMs: 280 },
      { startFrame: "11520", frames: 480, peakMs: 250, peakFrame: "11520", audioMs: 10 },
    ],
  });
});

test("按 CAP 拆分回调，精确计入达到 250ms 的短尾块而非用块占比估计时长", () => {
  const data = withQueue();
  data.trace.output.bufferFrames = 2400;
  data.trace.render = data.trace.render.filter((_, i) => i % 5 === 0).map((r) => ({ ...r, frames: 2400, padding: 0 }));
  data.queueBlocks = data.trace.render.flatMap(({ graphFrame }, i) => [
    { graphFrame, n: 2048, depth: i < 5 ? i * 2400 + 2048 : 2048 },
    { graphFrame: String(Number(graphFrame) + 2048), n: 352, depth: i < 5 ? (i + 1) * 2400 : 352 },
  ]);
  data.highWater = 12000;
  const { queue } = inspectRender(data, 10, true);
  assert.equal(queue.depthMs.sampleCount, 400);
  assert.equal(queue.atLeast250Ms.blocks, 1);
  assert.equal(queue.atLeast250Ms.frames, 352);
  assert.equal(queue.atLeast250Ms.frameShare, 352 / 480000);
  assert.equal(queue.atLeast250Ms.audioMs, 352 / 48);
  data.queueBlocks.splice(0, 2, { graphFrame: "0", n: 2400, depth: 2400 });
  assert.throws(() => inspectRender(data, 10));
});

test("实际诊断强制提供队列样本，拒绝遗漏、额外、越界、跳变和虚报峰值", () => {
  assert.throws(() => inspectRender(fixture(), 10, true));
  assert.deepEqual(inspectRender(withQueue(), 10, true).queue.atLeast250Ms.worstWindows, []);
  for (const change of [
    (d) => (d.queueBlocks = []),
    (d) => d.queueBlocks.pop(),
    (d) => d.queueBlocks.push(d.queueBlocks[0]),
    (d) => (d.queueBlocks[0].graphFrame = "1"),
    (d) => (d.queueBlocks[1].n = 479),
    (d) => (d.queueBlocks[1].depth = 479),
    (d) => (d.queueBlocks[1].depth = d.highWater = 961),
    (d) => (d.queueBlocks[1].depth = d.highWater = 480.5),
    (d) => (d.highWater = 960),
  ]) {
    const data = withQueue();
    change(data);
    assert.throws(() => inspectRender(data, 10));
  }
});

test("拒绝非静音提交、来源替换、时序回退、短采样、容量不足和帧缺口", () => {
  for (const change of [
    (v) => (v.trace.render[25].flags = 0),
    (v) => (v.trace.input = { id: "other" }),
    (v) => v.trace.capture.push({}),
    (v) => (v.trace.render[80].devicePosition = 2),
    (v) => (v.trace.render[9].submitted = 1),
    (v) => v.trace.render.splice(501, 1),
    (v) => (v.trace.render[100].graphFrame = "4"),
    (v) => (v.trace.end = 5000000),
    (v) => (v.frames = "479999"),
    (v) => (v.tones[0] = 500),
    (v) => (v.capacity = 95999),
    (v) => (v.highWater = 999999),
  ]) {
    const data = fixture();
    change(data);
    assert.throws(() => inspectRender(data, 10));
  }
});
