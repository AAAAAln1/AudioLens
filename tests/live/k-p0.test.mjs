import assert from "node:assert/strict";
import { test } from "node:test";
import { read, safe, root } from "../../scripts/live/io.mjs";
import { expand } from "../../scripts/live/matrix.mjs";
import { developmentOnly, groups } from "../../scripts/live/k-p0.mjs";
import { checkTaps, compareOutputs, fixture, judge } from "../../scripts/live/k-p0-judge.mjs";
import { loadWasm, parseNative, renderWasm } from "../../scripts/live/k-p0-kernels.mjs";

test("冻结 K 计划完整且不能混入正式验收", () => {
  developmentOnly({ candidateId: null, status: "DEVELOPMENT" });
  for (const manifest of [
    { candidateId: "release", status: "DEVELOPMENT" },
    { candidateId: null, status: "READY" },
    {},
  ])
    assert.throws(() => developmentOnly(manifest));
  const matrix = read(safe(root, "tests/live/matrix.v1.json"));
  const cells = expand({ matrix, requirements: { features: [], outputs: [] } });
  const batches = groups(matrix, cells);
  assert.equal(batches.length, 6);
  for (const batch of batches) {
    assert.equal(batch.cases.length, 12);
    for (const face of ["W", "N"])
      assert.deepEqual(
        batch.cases.filter((x) => x.cell.face === face).map((x) => x.layout),
        ["64", "128", "256", "512", "1024", "var"],
      );
  }
  assert.throws(() => groups({ ...matrix, seed: 42 }, cells));
  assert.throws(() => groups(matrix, cells.slice(1)));
  assert.throws(() => groups(matrix, [...cells, cells[0]]));
  assert.throws(() => groups(matrix, [{ ...cells[0], seconds: 59 }, ...cells.slice(1)]));
});

test("低电平标识可复现、声道不同且不含静音", () => {
  const input = fixture(4097, 2);
  assert.deepEqual(input, fixture(4097, 2));
  assert.equal(new Set(input).size, input.length);
  assert.ok(input.every((x) => x !== 0 && Math.abs(x) < 1 / 32));
  assert.throws(() => fixture(0, 1));
});

const request = { rate: 48000, channels: 2, layout: "var" };
const meta = { ...request, frames: "2", latencyFrames: 32, invalidSamples: 0 };
test("原生 stdout 只允许匹配请求的严格 JSON", () => {
  assert.deepEqual(parseNative(JSON.stringify(meta) + "\n", request), meta);
  for (const change of [
    { rate: 44100 },
    { channels: 1 },
    { layout: "64" },
    { frames: 2 },
    { frames: "02" },
    { latencyFrames: -1 },
    { invalidSamples: "0" },
    { extra: true },
  ])
    assert.throws(() => parseNative(JSON.stringify({ ...meta, ...change }), request));
  assert.throws(() => parseNative("noise\n" + JSON.stringify(meta), request));
});

test("逐样本参考定位启动、声道、移帧、非有限值及尾部错误", () => {
  const input = Float32Array.of(0.01, -0.02, 0.03, 0.015);
  const out = new Float32Array(68);
  out.set(input, 64);
  assert.equal(judge(input, 2, out, meta).firstError, null);
  for (const [index, value] of [
    [0, -0],
    [63, 1],
    [64, input[1]],
    [65, NaN],
    [66, input[0]],
    [67, Infinity],
  ]) {
    const changed = out.slice();
    changed[index] = value;
    const error = judge(input, 2, changed, meta).firstError;
    assert.equal(error.point, "main");
    assert.equal(error.frame, index >> 1);
    assert.equal(error.channel, index % 2);
    assert.deepEqual(compareOutputs(out, changed, "main"), error);
  }
  assert.equal(judge(input, 2, out.slice(0, -2), meta).firstError.frame, 33);
  assert.equal(
    judge(
      input,
      2,
      new Float32Array(70).map((_, i) => out[i] ?? 0),
      meta,
    ).firstError.frame,
    34,
  );
  const shifted = new Float32Array(70);
  shifted.set(input, 66);
  const result = judge(input, 2, shifted, { ...meta, latencyFrames: 33 });
  assert.equal(result.measuredLatencyFrames, 33);
  assert.equal(result.firstError.frame, 32);
  for (const [point, value] of [
    ["latencyFrames", 31],
    ["invalidSamples", 1],
    ["frames", "3"],
  ])
    assert.equal(judge(input, 2, out, { ...meta, [point]: value }).firstError.point, point);
});

test("单声道声像采用 f32 系数，输入与处理后独立定位", () => {
  const input = Float32Array.of(0.125);
  const expected = 0.0883883461356163;
  const planes = Array.from({ length: 4 }, () => Float32Array.of(expected));
  assert.equal(checkTaps(input, 1, 0, 1, planes), null);
  planes[3][0] = 0;
  assert.equal(checkTaps(input, 1, 0, 1, planes).point, "processed");
  planes[0][0] = NaN;
  assert.equal(checkTaps(input, 1, 0, 1, planes).point, "input");
});

test("真实 LiveKernel WASM 短序列跨块一致，排空不计入源时长", async () => {
  const wasm = await loadWasm();
  for (const channels of [1, 2]) {
    const input = fixture(1503, channels);
    const runs = ["64", "var"].map((layout) => renderWasm(wasm.create, input, { ...request, channels, layout }));
    assert.deepEqual(
      runs.map((r) => r.metadata.calls),
      [25, 9],
    );
    for (const { output, metadata, tapError } of runs) {
      const result = judge(input, channels, output, metadata, tapError);
      assert.equal(result.firstError, null);
      assert.equal(result.measuredLatencyFrames, 32);
      assert.equal(result.outputFrames, 1535);
      assert.ok(result.rms > 0 && result.peak < 1 / 32);
    }
    assert.equal(compareOutputs(runs[0].output, runs[1].output, "blockInvariant"), null);
  }
});
