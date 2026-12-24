import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeSilence } from "../../scripts/live/wasapi.mjs";
import { hardwareGaps } from "../../scripts/live/io.mjs";
import { selectCells, requiredSpace, setupGaps, t02Path, recomputeCapture } from "../../scripts/live/measurement.mjs";
import { detectFaults, nearestRankPercentile, recomputeT01, recomputeT12 } from "../../scripts/live/judges/index.mjs";

const base = { machine: "H2", face: "N", rate: 48000, graph: "P0", period: "short", client: "local", round: 1 };
const s = { ...base, group: "S", tests: ["T01", "T11"], cellId: "fixture-s", seconds: 660 };
const rtl = { ...base, group: "RTL", tests: ["T02"], cellId: "fixture-rtl", seconds: null };
const soak = {
  ...base,
  group: "X",
  graph: "P4",
  tests: ["T01", "T06", "T11", "T12"],
  cellId: "fixture-soak",
  input: "loop",
  seconds: 86400,
};
const cells = [s, rtl, soak, { ...soak, input: "cpu50", tests: ["T11"] }, { ...rtl, group: "F02" }];

test("H2 不额外要求超线程，H1 核验笔记本、交流供电、集显与平衡计划", () => {
  const info = { os: "Windows 11", storage: "SSD", cores: 8, threads: 8, ramGiB: 16 };
  const proof = { wiring: ["A1", "A2"], periodMs: 5, integratedGpu: "iGPU" };
  assert.deepEqual(hardwareGaps("H2", info, proof, "x64"), []);
  for (const periodMs of [null, 0, 5.1, "5"]) assert.ok(hardwareGaps("H2", info, { ...proof, periodMs }, "x64").length);
  const h1 = {
    ...info,
    cores: 4,
    acOnline: true,
    chassis: [10],
    power: "381b4222-f694-41f0-9685-ff5bb260df2e",
    gpu: ["iGPU"],
  };
  assert.deepEqual(hardwareGaps("H1", h1, proof, "x64"), []);
  for (const bad of [
    { acOnline: false },
    { power: "high" },
    { chassis: [3] },
    { gpu: ["other"] },
    { ramGiB: 32 },
    { threads: 16 },
  ])
    assert.equal(hardwareGaps("H1", { ...h1, ...bad }, proof, "x64").length, 1);
});

test("measurement selectors never substitute feature mappings, machines or durations", () => {
  for (const [mode, args, cell] of [
    ["hardware", { test: "T02" }, rtl],
    ["bench", { matrix: "S" }, s],
    ["soak", { surface: "N", hours: "24" }, soak],
  ]) {
    assert.deepEqual(selectCells(cells, mode, { machine: "H2", ...args }), [cell]);
    assert.deepEqual(selectCells(cells, mode, { machine: "H2", cell: cell.cellId }), [cell]);
    assert.throws(() => selectCells(cells, mode, { machine: "H1", cell: cell.cellId }));
    assert.throws(() => selectCells(cells, mode, { machine: "H2", ...args, cell: cell.cellId }));
  }
  assert.throws(() => selectCells(cells, "soak", { machine: "H2", surface: "N", hours: "8" }));
  assert.throws(() => selectCells(cells, "bench", { machine: "H2", matrix: "K" }));
  assert.equal(requiredSpace(soak), 10 * 1024 ** 3 + 1.5 * 6 * 8 * 48000 * 86400);
  assert.equal(t02Path(rtl), "ndShortP0P1");
  assert.equal(t02Path({ ...rtl, face: "W", graph: "P4" }), "wP3P4");
  assert.equal(t02Path({ ...rtl, face: "D", graph: "P2" }), "ndP2");
  const devices = ["audioinput", "audiooutput"].map((kind) => ({
    kind,
    probe: { supported: true, mix: { rate: 48000 }, periods: { minimum: 480 } },
  }));
  assert.equal(setupGaps(rtl, devices, 1024 ** 4).filter((msg) => msg.includes("5 ms")).length, 2);
  assert.match(setupGaps(soak, devices, requiredSpace(soak) - 1)[0], /字节/);
});

function silent() {
  return {
    source: "wasapi-output-silence",
    input: null,
    capture: [],
    session: { phase: "idle" },
    error: null,
    qpcHz: 10_000_000,
    start: 300000,
    end: 600000,
    frames: "960",
    droppedEvents: 0,
    counters: { inputFrames: 0, underflows: 0, overflows: 0, invalidSamples: 0 },
    output: { current: { format: { rate: 48000 }, frames: 480 }, clockHz: 48000, bufferFrames: 960 },
    render: [0, 1].map((i) => ({
      graphFrame: String(i * 480),
      enter: 400000 + i * 100000,
      submitted: 401000 + i * 100000,
      leave: 402000 + i * 100000,
      devicePosition: i * 480,
      deviceTime100ns: 400000 + i * 100000,
      frames: 480,
      padding: 480,
      flags: 2,
    })),
  };
}
test("QPC uses device ticks, actual render frames and chronological driver submission", () => {
  const trace = silent(),
    result = analyzeSilence(trace);
  assert.equal(result.ratio.p99, 0.02);
  assert.equal(result.submitMs.max, 0.1);
  assert.equal(result.eligibleForMatrix, false);
  trace.droppedEvents = 1;
  assert.equal(analyzeSilence(trace).withinCallbackBudget, false);
  for (const bad of [
    { flags: 0 },
    { graphFrame: "481" },
    { submitted: 5000000 },
    { leave: 500000 },
    { padding: 481 },
    { devicePosition: 0 },
  ]) {
    const raw = silent();
    Object.assign(raw.render[1], bad);
    assert.throws(() => analyzeSilence(raw));
  }
});

function timing() {
  const total = s.seconds * 10;
  return {
    cellId: s.cellId,
    profile: s.graph,
    mode: "physical",
    startMonotonicNs: 0,
    endMonotonicNs: s.seconds * 1e9,
    samples: Array.from({ length: total }, (_, i) => ({
      frameCount: 4800,
      sampleRateHz: 48000,
      graphFrame: String(i * 4800),
      startMonotonicNs: i * 1e8,
      endMonotonicNs: i * 1e8 + 1e6,
    })),
    discontinuities: [],
    continuity: Array.from({ length: s.seconds }, (_, second) => ({
      second,
      externalFrames: 48000,
      underflows: 0,
      overflows: 0,
      unexpectedSilence: 0,
      droppedFrames: 0,
      duplicatedFrames: 0,
      nonFinite: 0,
      lostTraceEvents: 0,
      rtAllocations: 0,
      rtLockWaits: 0,
      missedSubmissions: 0,
    })),
  };
}

test("T01 excludes warmup from percentiles but retains all integrity failures", () => {
  const raw = timing();
  for (const callback of raw.samples.slice(0, 600)) callback.endMonotonicNs += 8e7;
  const result = recomputeT01(raw, s);
  assert.equal(result.pass, true);
  assert.equal(result.statistics.sampleCount, 6000);
  assert.equal(result.statistics.p99, 0.01);
  for (const key of ["underflows", "lostTraceEvents", "rtAllocations", "rtLockWaits", "missedSubmissions"]) {
    raw.continuity[0][key] = 1;
    assert.equal(recomputeT01(raw, s).pass, false);
    raw.continuity[0][key] = 0;
  }
  raw.samples[0].endMonotonicNs = 1e8;
  assert.equal(recomputeT01(raw, s).pass, false);
  assert.equal(nearestRankPercentile([4, 2], 0), 2);
  assert.throws(() => nearestRankPercentile([1], NaN));
});
test("T01 rejects zero duration, backwards time, gaps, omissions and substituted cells", () => {
  for (const mutate of [
    (r) => r.continuity.pop(),
    (r) => delete r.continuity[0].rtLockWaits,
    (r) => r.endMonotonicNs--,
    (r) => (r.samples[0].endMonotonicNs = 0),
    (r) => (r.samples[1].startMonotonicNs = 0),
    (r) => (r.samples[1].graphFrame = "4801"),
    (r) => (r.samples[2].sampleRateHz = 44100),
    (r) => (r.profile = "constructor"),
    (r) => (r.cellId = "other"),
    (r) => (r.mode = "fixture"),
  ]) {
    const raw = timing();
    mutate(raw);
    assert.throws(() => recomputeT01(raw, s), { code: "INVALID_EVIDENCE" });
  }
  const manifest = {
    runId: "r",
    candidateId: "c",
    matrixHash: "m",
    specHash: "s",
    budgetHash: "b",
    machine: { fingerprint: "f" },
  };
  const valid = {
    ...timing(),
    ...manifest,
    profile: s.graph,
    sampleRateHz: s.rate,
    client: s.client,
    round: s.round,
    fingerprint: "f",
    inputPeriodFrames: 240,
    outputPeriodFrames: 240,
  };
  assert.equal(recomputeCapture(valid, s, "T01", manifest).pass, true);
  for (const bad of [
    { candidateId: "wrong" },
    { outputPeriodFrames: 241 },
    { inputPeriodFrames: null },
    { client: "webview2" },
    { fixture: true },
    { round: 2 },
  ])
    assert.throws(() => recomputeCapture({ ...valid, ...bad }, s, "T01", manifest), { code: "INVALID_EVIDENCE" });
});

test("T12 cannot claim a short run by changing its self-reported duration or frame count", () => {
  const frames = soak.seconds * soak.rate;
  const raw = {
    mode: "physical",
    profile: soak.graph,
    cellId: soak.cellId,
    sampleRateHz: soak.rate,
    startMonotonicNs: 0,
    endMonotonicNs: soak.seconds * 1e9,
    requiredDurationSeconds: soak.seconds,
    expectedFrames: frames,
    frameRanges: [{ startFrame: 0, frameCount: frames }],
  };
  assert.equal(recomputeT12(raw, soak).pass, true);
  assert.equal(recomputeT12({ ...raw, endMonotonicNs: raw.endMonotonicNs - 1 }, soak).pass, false);
  for (const bad of [
    { expectedFrames: 1 },
    { requiredDurationSeconds: 1 },
    { sampleRateHz: 44100 },
    { frameNumbers: [1] },
    { frameRanges: [{ startFrame: 0, endFrame: frames, frameCount: 1 }] },
  ])
    assert.throws(() => recomputeT12({ ...raw, ...bad }, soak), { code: "INVALID_EVIDENCE" });
});

test("expected silence is not an interruption, while a missing tail and reordered clocks are detected", () => {
  const clean = Array.from({ length: 512 }, () => [0, 0]);
  assert.deepEqual(detectFaults(clean, clean, 48000), []);
  assert.deepEqual(detectFaults(clean, clean.slice(0, -2), 48000), ["truncated-tail"]);
  assert.deepEqual(detectFaults(clean, [...clean, [0, 0]], 48000), ["duplicate-block"]);
  assert.throws(() => detectFaults(clean, { frames: clean, timestampsNs: [2, 1] }, 48000));
  assert.throws(() => detectFaults(clean, [[NaN, 0]], 48000));
});
