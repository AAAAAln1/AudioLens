import assert from "node:assert/strict";

// 评测器只接收交错双声道 PCM，不读取参数、滤波器系数或内核状态。
export const targets = {
  pop: ["2500", "1000", 1],
  electronic: ["80", "1000", 3],
  concert: ["side", "1000", 1],
  vocal: ["1000", "150", 2],
  film: ["dialogue", "background", 2],
  night: ["quiet", "explosion", 4],
  lesson: ["speechBand", "lowBand", 2],
  game: ["presence", "bassBand", 2],
  rest: ["1000", "8000", 1],
};
const grid = (lo, step, n) => Array.from({ length: n }, (_, i) => lo + step * i);
export const bands = {
  80: [80],
  150: [150],
  1000: [1000],
  2500: [2500],
  8000: [8000],
  side: [1000],
  speechBand: grid(1000, 100, 31),
  lowBand: grid(100, 10, 31),
  presence: grid(2000, 100, 21),
  bassBand: grid(80, 10, 9),
};
const sine = (hz, t) => Math.sin(2 * Math.PI * hz * t);
function tone(hz, frames, rate) {
  const x = new Float64Array(frames);
  for (let k = 0; k < hz.length; k++) {
    const phase = (Math.PI * k * (k - 1)) / hz.length;
    for (let i = 0; i < frames; i++) x[i] += Math.sin((2 * Math.PI * hz[k] * i) / rate + phase);
  }
  return x;
}
function scale(x, rmsDbfs) {
  const gain = 10 ** (rmsDbfs / 20) / Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
  return x.map((v) => v * gain);
}
// 固定合成对白：四个不同基频的有声元音，三个共振峰随音节改变。
function speech(rate) {
  return Float64Array.from({ length: rate }, (_, i) => {
    const j = Math.floor((4 * i) / rate),
      t = i / rate - j / 4;
    const f0 = [120, 150, 130, 140][j],
      f1 = [650, 350, 500, 400][j],
      f2 = [1250, 2100, 1600, 2200][j];
    let v = 0;
    for (let f = f0; f <= 4000; f += f0) {
      const formant = (center, width) => Math.exp(-(((f - center) / width) ** 2));
      v += (formant(f1, 120) + 0.8 * formant(f2, 200) + 0.55 * formant(2800, 260)) * sine(f, t);
    }
    return v * Math.sin(4 * Math.PI * t) ** 2;
  });
}
function burst(rate) {
  let state = 317,
    low = 0;
  return Float64Array.from({ length: rate }, (_, i) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    low += (1 - Math.exp((-2 * Math.PI * 360) / rate)) * (state / 2147483648 - 1 - low);
    const t = i / rate;
    return (low + 0.25 * sine(70, t)) * (1 - Math.exp(-100 * t)) * Math.exp(-2.5 * t);
  });
}
export function fixture(rate) {
  const chunks = [],
    windows = {};
  let at = 0;
  function add(mid, side = null) {
    const x = new Float32Array(mid.length * 2);
    for (let i = 0; i < mid.length; i++) {
      x[i * 2] = mid[i] + (side?.[i] ?? 0);
      x[i * 2 + 1] = mid[i] - (side?.[i] ?? 0);
    }
    chunks.push(x);
    at += mid.length;
  }
  // 400 ms 预热后截取 300 ms 整周期稳态，所有频段 RMS 相同，1 kHz 侧声道单独发送。
  for (const [name, hz] of Object.entries(bands)) {
    const x = scale(tone(hz, (rate * 7) / 10, rate), -54);
    windows[name] = [at + (rate * 4) / 10, at + x.length, name === "side" ? -1 : 1];
    if (name === "side") add(new Float64Array(x.length), x);
    else add(x);
  }
  const voice = speech(rate);
  // 同时发送正交的中置对白和侧向背景，单次混合渲染保留联动压缩。
  add(new Float64Array(rate / 2));
  windows.dialogue = [at, at + rate, 1];
  windows.background = [at, at + rate, -1];
  add(scale(voice, -54), scale(tone([90, 180, 270, 360], rate, rate), -54));
  add(new Float64Array(rate / 2));
  windows.quiet = [at, at + rate, 1];
  add(scale(voice, -54));
  windows.explosion = [at, at + rate, 1];
  add(scale(burst(rate), -22));
  const pcm = new Float32Array(at * 2);
  let pos = 0;
  for (const chunk of chunks) {
    pcm.set(chunk, pos);
    pos += chunk.length;
  }
  return { pcm, windows };
}
export function levels(pcm, windows) {
  const dbfs = {};
  let peak = 0;
  for (const v of pcm) peak = Math.max(peak, Math.abs(v));
  assert.ok(Number.isFinite(peak), "非有限 PCM");
  for (const [key, [from, to, sign]] of Object.entries(windows)) {
    let energy = 0;
    for (let i = from; i < to; i++) energy += ((pcm[2 * i] + sign * pcm[2 * i + 1]) * 0.5) ** 2;
    dbfs[key] = 10 * Math.log10(energy / (to - from));
    assert.ok(Number.isFinite(dbfs[key]), `无效信号 ${key}`);
  }
  return { peak, dbfs };
}
export function measure(input, output, windows, id) {
  assert.equal(input.length, output.length);
  if (id === "flat") {
    const at = input.findIndex((v, i) => v !== output[i]);
    if (at !== -1) throw Error(`P0 frame=${at >> 1} channel=${at % 2} dry=${input[at]} wet=${output[at]}`);
  }
  const dry = levels(input, windows),
    wet = levels(output, windows);
  const gain = (k) => wet.dbfs[k] - dry.dbfs[k];
  const normalizedDb = Object.fromEntries(Object.keys(windows).map((k) => [k, gain(k) - gain("1000")]));
  const data = { dry, wet, normalizedDb };
  if (id === "flat") return { ...data, identicalSamples: input.length };
  const [a, b] = targets[id];
  const primaryDb = normalizedDb[a] - normalizedDb[b];
  assert.ok(Number.isFinite(primaryDb));
  return { ...data, primaryDb };
}
export function evaluate(id, strength, value, previous) {
  assert.ok(Number.isFinite(value));
  const failures = [],
    checks = {};
  if (strength === "standard" || id === "night" || id === "lesson") {
    checks.minimumDb = targets[id][2];
    checks.marginDb = value - checks.minimumDb;
    if (checks.marginDb < 0) failures.push("minimumDb");
  }
  if (strength !== "light") {
    if (!Number.isFinite(previous)) failures.push("missingPrevious");
    else {
      checks.increaseDb = value - previous;
      if (checks.increaseDb <= 0) failures.push("strictOrder");
    }
  }
  return { checks, failures };
}
