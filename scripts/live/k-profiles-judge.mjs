import assert from "node:assert/strict";
import { compile, expand, specHash } from "./matrix.mjs";
import { sha } from "./io.mjs";

export const variable = [1, 127, 240, 17, 480, 513];
export const seed = 20261220;
export const latency = 64;
export function pairs(source, matrix) {
  assert.equal(sha(source), specHash);
  const frozen = compile(source);
  assert.deepEqual(matrix, frozen.matrix);
  assert.deepEqual(matrix.K, {
    kernels: ["rust", "wasm"],
    rates: [44100, 48000, 96000],
    channels: [1, 2],
    blocks: [64, 128, 256, 512, 1024, variable],
    seconds: 60,
  });
  assert.equal(matrix.seed, seed);
  const cells = expand(frozen).filter((c) => c.group === "K" && ["P1", "P2"].includes(c.graph));
  const index = new Map(cells.map((c) => [c.cellId, c]));
  assert.equal(cells.length, 144);
  assert.equal(index.size, 144);
  const result = [];
  for (const graph of ["P1", "P2"])
    for (const rate of matrix.K.rates)
      for (const channels of matrix.K.channels)
        for (const block of matrix.K.blocks) {
          const blocks = [block].flat();
          const period = blocks.join("-");
          const cases = ["N_rust", "W_wasm"].map((key) => {
            const id = `K_T03_numeric_adapter_${key}_${graph}_seed${seed}_${channels}ch_${rate}_${period}_1`;
            const cell = index.get(id);
            assert.ok(cell?.seconds === 60, id);
            return cell;
          });
          result.push({ graph, rate, channels, blocks, cases });
        }
  return result;
}

// 独立声明 W 端参数，与 Rust Scene::profile 回读逐键核对。
export function patch(graph) {
  assert.ok(["P1", "P2"].includes(graph));
  const speech = graph === "P1";
  const p = speech
    ? { hpfOn: 1, hpf: 80, gateOn: 1, gate: -50, compOn: 1, ratio: 3, "input.gainDb": 2 }
    : { graphic31: 1, width: 120, bass: 2, treble: 1, auto: 1 };
  if (!speech) for (let i = 0; i < 31; i++) p[`g31.${i}`] = i % 2 ? -2 : 2;
  (speech ? [-2, -1, 1, 2] : [1, -1, 2, -2, 1, -1, 2, -2]).forEach((db, i) => {
    p[`p${i}.on`] = 1;
    p[`p${i}.db`] = db;
  });
  return p;
}

const tones = [
  [40, 997, 8000],
  [53, 1511, 10000],
];
export function fixture(rate, channels) {
  const input = new Float32Array(rate * 60 * channels);
  let state = seed;
  // 首段冲激标记，末两秒等幅多音。中段用确定性宽带噪声和强弱阶跃保持时间线唯一。
  for (let c = 0; c < channels; c++) {
    input[127 * channels + c] = c ? -0.25 : 0.5;
    const cycle = new Float32Array(rate);
    for (let i = 0; i < rate; i++)
      for (const hz of tones[c]) cycle[i] += 0.04 * Math.sin((2 * Math.PI * hz * i) / rate);
    for (let i = rate; i < 60 * rate; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const amp = [0.01, 0.5, 3, 1][Math.floor(i / rate) % 4];
      input[i * channels + c] =
        i >= 58 * rate ? cycle[i % rate] : amp * (cycle[i % rate] + 0.05 * (state / 2 ** 32 - 0.5));
    }
  }
  return input;
}

export function probe(render, channels) {
  const x = Float32Array.from({ length: 8192 * channels }, (_, i) => 0.1 * Math.sin(i * 0.17));
  const positions = [127 * channels, 512 * channels + channels - 1, 1378 * channels];
  positions.forEach((i) => (x[i] = 0));
  const clean = render(x);
  positions.forEach((i, k) => (x[i] = [NaN, Infinity, -Infinity][k]));
  const dirty = render(x);
  assert.equal(clean.meta.invalid, 0);
  assert.equal(dirty.meta.invalid, channels === 1 ? 6 : 3);
  assert.ok(dirty.output.length === (8192 + latency) * 2 && dirty.output.every(Number.isFinite));
  assert.ok(dirty.output.subarray(-1024).some((v) => Math.abs(v) > 1e-4));
  assert.deepEqual(dirty.output, clean.output, "隔离后输出或后续状态受到污染");
  return { positions, invalid: dirty.meta.invalid, cleanHash: sha(clean.output), isolatedHash: sha(dirty.output) };
}

// 对齐后按最后一整秒正交投影，检测相对频带增益，排除纯增益、声道互换和静音。
export function bands(output, rate, channels) {
  return [0, 1].map((c) => {
    const response = (hz) => {
      let a = 0,
        b = 0;
      for (let i = 0; i < rate; i++) {
        const x = output[output.length - 2 * rate + 2 * i + c];
        const phase = (2 * Math.PI * hz * i) / rate;
        a += x * Math.sin(phase);
        b += x * Math.cos(phase);
      }
      return 20 * Math.log10((2 * Math.hypot(a, b)) / rate / 0.04);
    };
    const hz = tones[c % channels];
    const db = hz.map(response);
    const spread = Math.max(...db) - Math.min(...db);
    assert.ok(db.every(Number.isFinite) && spread > 0.3 && db[1] > -50, `效果平坦或无声 ${db}`);
    if (channels === 2) assert.ok(db[1] > response(tones[1 - c][1]) + 6, "立体声标识错位");
    return { hz, db, spread };
  });
}

export function judge({ output, meta }, request) {
  const { rate, channels, blocks, graph } = request;
  const frames = rate * 60;
  assert.equal(meta.frames, String(frames));
  assert.equal(meta.latency, latency);
  assert.equal(meta.invalid, 0);
  assert.deepEqual(meta.patch, patch(graph));
  assert.equal(output.length, 2 * (frames + latency));
  let calls = 0,
    sequence = 0,
    last = 0;
  // 逐块校验顺序，排空帧不进入源序列。
  for (let at = 0; at < frames; at += last) {
    last = Math.min(blocks[calls++ % blocks.length], frames - at);
    sequence = (sequence * 31 + last) >>> 0;
  }
  assert.equal(meta.sequence, sequence);
  assert.equal(meta.calls, calls);
  assert.equal(meta.last, last);
  let peak = 0,
    power = 0;
  const onset = [-1, -1];
  for (let i = 0; i < output.length; i++) {
    const x = output[i];
    if (!Number.isFinite(x)) throw Error(`非有限输出 ${i}`);
    if (channels === 1 && i % 2 && x !== output[i - 1]) throw Error(`单声道映射错误 ${i}`);
    if (x !== 0 && onset[i % 2] < 0) onset[i % 2] = Math.floor(i / 2) - 127;
    peak = Math.max(peak, Math.abs(x));
    power += x * x;
  }
  assert.deepEqual(onset, [latency, latency]);
  const rms = Math.sqrt(power / output.length);
  if (meta.peak !== undefined)
    assert.ok(Math.abs(peak - meta.peak) < 1e-6 && Math.abs(rms - meta.rms) < 1e-6, "节目表头偏差");
  return { peak, rms, onset, bands: bands(output, rate, channels) };
}

export function compare(a, b, rate) {
  assert.ok([44100, 48000, 96000].includes(rate) && a.length > 0 && a.length % 2 === 0);
  assert.equal(a.length, b.length);
  let power = 0,
    maxAbs = 0,
    worstSample = 0,
    maxGainDb = 0,
    windows = 0;
  // 每 100 ms 比较两个声道各自的有效窗口，静音仍纳入全长残差。
  for (let c = 0; c < 2; c++)
    for (let start = 0; start < a.length; start += rate / 5) {
      let aa = 0,
        bb = 0;
      const end = Math.min(a.length, start + rate / 5);
      for (let i = start + c; i < end; i += 2) {
        const d = Math.abs(a[i] - b[i]);
        if (d > maxAbs) {
          maxAbs = d;
          worstSample = i;
        }
        power += d * d;
        aa += a[i] ** 2;
        bb += b[i] ** 2;
      }
      if (Math.max(aa, bb) > (1e-10 * (end - start)) / 2) {
        windows++;
        maxGainDb = Math.max(maxGainDb, Math.abs(10 * Math.log10(aa / bb)));
      }
    }
  const rms = Math.sqrt(power / a.length);
  return {
    rms,
    dbfs: rms === 0 ? null : 20 * Math.log10(rms),
    maxAbs,
    worstSample,
    windows,
    maxGainDb,
    within: windows > 0 && rms <= 10 ** (-85 / 20) && maxGainDb <= 0.25,
  };
}
