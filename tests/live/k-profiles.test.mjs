import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { root, read } from "../../scripts/live/io.mjs";
import { bands, compare, fixture, judge, pairs, patch, probe, variable } from "../../scripts/live/k-profiles-judge.mjs";

test("只展开冻结 K 的 P1/P2，逐格配对且拒绝时长和块序列漂移", () => {
  const source = fs.readFileSync(path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md"), "utf8");
  const matrix = read(path.join(root, "tests/live/matrix.v1.json"));
  const requests = pairs(source, matrix);
  assert.equal(requests.length, 72);
  assert.equal(new Set(requests.flatMap((r) => r.cases.map((c) => c.cellId))).size, 144);
  assert.equal(requests.filter((r) => r.blocks.length === 6).length, 12);
  for (const { cases, blocks } of requests) {
    assert.deepEqual(
      cases.map((c) => c.client),
      ["rust", "wasm"],
    );
    for (const c of cases) assert.equal(c.period, blocks.join("-"));
  }
  matrix.K.seconds = 59;
  assert.throws(() => pairs(source, matrix));
  matrix.K.seconds = 60;
  matrix.K.blocks.at(-1).reverse();
  assert.throws(() => pairs(source, matrix));
});

test("W 场景固定参数、交替图示增益与参数 EQ", () => {
  const p1 = patch("P1"),
    p2 = patch("P2");
  assert.deepEqual([p1.hpf, p1.gate, p1.ratio, p1["input.gainDb"]], [80, -50, 3, 2]);
  assert.deepEqual([p2.width, p2.auto, p2.bass, p2.treble], [120, 1, 2, 1]);
  for (let i = 0; i < 31; i++) assert.equal(p2[`g31.${i}`], i % 2 ? -2 : 2);
  for (const [p, n] of [
    [p1, 4],
    [p2, 8],
  ])
    for (let i = 0; i < n; i++) {
      assert.equal(p[`p${i}.on`], 1);
      assert.ok(Math.abs(p[`p${i}.db`]) > 0);
    }
  assert.throws(() => patch("P0"));
});

const rate = 44100;
test("源长固定、标识通道不同且纯增益和静音不能冒充非平坦效果", () => {
  const x = fixture(rate, 2);
  assert.equal(x.length, rate * 120);
  assert.equal(x[254], 0.5);
  assert.equal(x[255], -0.25);
  const tail = x.slice(-2 * rate);
  assert.throws(
    () =>
      bands(
        tail.map((v) => v * 2),
        rate,
        2,
      ),
    /平坦/,
  );
  assert.throws(() => bands(tail.fill(0), rate, 2), /无声/);
});

test("同频带非平坦但交换声道时拒绝", () => {
  const x = new Float32Array(2 * rate);
  for (let i = 0; i < rate; i++) {
    const tone = (hz) => Math.sin((2 * Math.PI * i * hz) / rate);
    x[2 * i] = 0.04 * (tone(40) + 2 * tone(997) + tone(8000));
    x[2 * i + 1] = 0.04 * (tone(53) + 2 * tone(1511) + tone(10000));
  }
  assert.equal(bands(x, rate, 2).length, 2);
  assert.throws(() =>
    bands(
      x.map((_, i) => x[i ^ 1]),
      rate,
      2,
    ),
  );
});

test("残差与有效窗口增益分别判定，拒绝空样本、失声和截断", () => {
  const x = new Float32Array(2 * rate).fill(0.001);
  const y = x.slice();
  const exact = compare(x, y, rate);
  assert.equal(exact.rms, 0);
  assert.equal(exact.dbfs, null);
  assert.equal(exact.windows, 20);
  assert.ok(exact.within);
  y.fill(0.00104);
  const gain = compare(x, y, rate);
  assert.ok(gain.dbfs < -85 && gain.maxGainDb > 0.25 && !gain.within);
  assert.equal(compare(x, y.fill(-0.001), rate).within, false);
  assert.equal(compare(x, y.fill(0), rate).within, false);
  assert.equal(compare(y, y, rate).within, false);
  assert.throws(() => compare(x, y.subarray(2), rate));
  assert.throws(() => compare([], [], rate));
});

test("隔离探针核对单声道复制计数并捕获后续污染", () => {
  // 仅用于判定器反例，不进入运行器或诊断汇总。
  for (const channels of [1, 2]) {
    const mock = (x, delta = 0, pollute = false) => {
      const invalid = x.filter((v) => !Number.isFinite(v)).length * (3 - channels);
      const output = new Float32Array(2 * (8192 + 64)).fill(0.1);
      if (pollute && invalid) output[output.length - 1] = 0;
      return { output, meta: { invalid: invalid ? invalid + delta : 0 } };
    };
    const ok = probe(mock, channels);
    assert.equal(ok.invalid, channels === 1 ? 6 : 3);
    assert.equal(ok.cleanHash, ok.isolatedHash);
    assert.throws(() => probe((x) => mock(x, -1), channels));
    assert.throws(() => probe((x) => mock(x, 0, true), channels), /污染/);
  }
});

test("变长序列摘要、源帧、尾块、冲激延迟和非有限输出均独立核验", () => {
  const request = { graph: "P1", rate, channels: 1, blocks: variable };
  const frames = rate * 60;
  const meta = { frames: String(frames), invalid: 0, latency: 64, patch: patch("P1"), calls: 0, last: 0, sequence: 0 };
  let remaining = frames;
  while (remaining) {
    meta.last = Math.min(remaining, variable[meta.calls++ % 6]);
    meta.sequence = (Math.imul(meta.sequence, 31) + meta.last) >>> 0;
    remaining -= meta.last;
  }
  const output = new Float32Array((frames + 64) * 2);
  output.fill(0.5, 382, 384);
  for (let i = 0; i < rate; i++) {
    const tone = (hz) => Math.sin((2 * Math.PI * i * hz) / rate);
    const at = output.length - 2 * rate + 2 * i;
    output[at] = output[at + 1] = 0.04 * (tone(40) + 2 * tone(997) + tone(8000));
  }
  const check = (changes) => judge({ output, meta: { ...meta, ...changes } }, request);
  assert.deepEqual(check({}).onset, [64, 64]);
  for (const change of [
    { frames: String(frames - 1) },
    { sequence: meta.sequence + 1 },
    { last: meta.last + 1 },
    { calls: meta.calls - 1 },
    { invalid: 1 },
    { latency: 63 },
  ])
    assert.throws(() => check(change));
  output.fill(0.1, 380, 382);
  assert.throws(() => check({}));
  output[380] = NaN;
  assert.throws(() => check({}), /非有限/);
});
