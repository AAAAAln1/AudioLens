import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { endianness } from "node:os";
import { findLatestRun } from "./candidate.mjs";
import { root, hash, sha, read, write, safe, now, print } from "./io.mjs";
import { targets, fixture, measure, evaluate, bands } from "./k-listening-judge.mjs";

const wasm = "src/workers/live/audiolens_live.wasm",
  contract = "contracts/live/presets.v1.json";
const spec = "../AudioLens_Live_全功能开发与验收规范.md",
  matrix = "tests/live/matrix.v1.json",
  budget = "config/live-budget.v1.json";
const rates = [44100, 48000, 96000],
  strengths = { light: 0.5, standard: 1, strong: 1.5 };
function fingerprints() {
  const paths = [
    wasm,
    contract,
    spec,
    matrix,
    budget,
    "config/live-dsp.json",
    "contracts/live/parameters.v1.json",
    "src/core/dsp/biquad.ts",
    "src/core/live/mix.ts",
    "src/core/live/parameters.ts",
    "src/core/live/kernel.ts",
    "scripts/live/k-listening.mjs",
    "scripts/live/k-listening-judge.mjs",
    "scripts/live/io.mjs",
    "scripts/live/candidate.mjs",
    "package.json",
  ];
  return Object.fromEntries(paths.map((file) => [file, hash(file)]));
}
function render({ Mixer, module, prepare }, rate, params, pcm) {
  const mixer = new Mixer(module, rate);
  mixer.mask = 1;
  assert.ok(mixer.set(0, prepare(params, rate)));
  const strip = mixer.strips[0].dsp,
    bus = mixer.buses[0];
  const latency = strip.api.latency() + bus.api.latency();
  const output = new Float32Array(pcm.length + 2 * latency);
  const input = [[new Float32Array(128), new Float32Array(128)]];
  // 用零帧排尽两级固定延迟，保留节目总线而非滤波前测点。
  for (let at = 0; at < output.length / 2; at += 128) {
    const n = Math.min(128, output.length / 2 - at);
    for (let i = 0; i < n; i++) {
      input[0][0][i] = pcm[2 * (at + i)] ?? 0;
      input[0][1][i] = pcm[2 * (at + i) + 1] ?? 0;
    }
    if (!mixer.process(input, n)) throw Error(`Mixer frame=${at}`);
    for (let i = 0; i < n; i++) {
      output[2 * (at + i)] = bus.planes[4][i];
      output[2 * (at + i) + 1] = bus.planes[5][i];
    }
  }
  for (const kernel of [strip, ...mixer.buses]) assert.equal(kernel.api.fault_count(kernel.handle), 0n);
  assert.ok(
    output.subarray(0, 2 * latency).every((x) => x === 0),
    "延迟前有输出",
  );
  return { latency, aligned: output.subarray(2 * latency), outputHash: sha(output) };
}
function runRate(k, rate, directory, report, info) {
  const { pcm, windows } = fixture(rate);
  const inputHash = sha(pcm);
  report.fixtures[rate] = { inputHash, windows, frames: pcm.length / 2 };
  for (const id of ["flat", ...Object.keys(targets)]) {
    let previous;
    for (const strength of id === "flat" ? ["standard"] : Object.keys(strengths)) {
      const start = performance.now();
      const row = {
        ...info,
        cellId: `W-T03-F12-${rate}-${id}-${strength}`,
        rate,
        id,
        strength,
        inputHash,
        startedUtc: now(),
        expectedFrames: String(pcm.length / 2),
        failures: [],
      };
      try {
        const patch = k.preset(id, strengths[strength]);
        assert.deepEqual(patch, k.presets[id][strength], "冻结预设不匹配");
        const defaults = k.defaults();
        row.delta = Object.fromEntries(Object.entries(patch).filter(([key, v]) => defaults[key] !== v));
        const { latency, aligned, outputHash } = render(k, rate, { ...defaults, ...patch }, pcm);
        row.latencyFrames = latency;
        row.actualFrames = String(aligned.length / 2);
        row.outputHash = outputHash;
        row.alignedHash = sha(aligned);
        row.metrics = measure(pcm, aligned, windows, id);
        if (id !== "flat") Object.assign(row, evaluate(id, strength, row.metrics.primaryDb, previous));
      } catch (error) {
        row.error = String(error).slice(0, 1200);
        row.failures.push("measurement");
      }
      previous = row.metrics?.primaryDb;
      row.endedUtc = now();
      row.elapsedMonotonicMs = performance.now() - start;
      row.exitCode = Number(row.failures.length > 0);
      row.status = row.exitCode ? "FAIL" : "DIAGNOSTIC";
      write(path.join(directory, row.cellId + ".json"), row);
      report.results.push(row);
    }
  }
  assert.equal(sha(pcm), inputHash);
}
async function main() {
  assert.deepEqual(process.argv.slice(2), ["--development"]);
  assert.equal(process.version, "v22.19.0");
  assert.equal(endianness(), "LE");
  assert.equal(path.relative(root, process.cwd()), "");
  const { directory: run, manifest } = findLatestRun();
  const { runId, specHash, matrixHash, budgetHash, candidateId } = manifest;
  assert.equal(manifest.status, "DEVELOPMENT");
  assert.equal(candidateId, null);
  const directory = fs.mkdtempSync(safe(run, "review/k-listening-"));
  print({ directory });
  const info = { runId, specHash, matrixHash, budgetHash, candidateId, official: false, face: "W", source: "fixture" };
  const start = performance.now();
  const report = {
    ...info,
    startedUtc: now(),
    command: process.argv,
    node: process.version,
    scope: "T03 F12 offline listening only; not T04 or native",
    fixtureVersion: 1,
    bands,
    targets,
    rule: "[A,B,min dB]: gain(A)-gain(B), 1 kHz normalized. Standard minima; night/lesson all strengths. Strict adjacent increase.",
    rates,
    strengths,
    fixtures: {},
    results: [],
  };
  try {
    report.hashes = fingerprints();
    assert.equal(report.hashes[spec], specHash);
    assert.equal(report.hashes[matrix], matrixHash);
    assert.equal(report.hashes[budget], budgetHash);
    const bytes = fs.readFileSync(wasm);
    assert.equal(sha(bytes), read("config/live-dsp.json").sha256);
    assert.equal(sha(bytes), report.hashes[wasm]);
    const { Mixer } = await import("../../src/core/live/mix.ts");
    const { prepare } = await import("../../src/core/live/kernel.ts");
    const { preset, defaults } = await import("../../src/core/live/parameters.ts");
    const k = {
      Mixer,
      prepare,
      preset,
      defaults,
      presets: read(contract).presets,
      module: new WebAssembly.Module(bytes),
    };
    write(path.join(directory, "START.json"), report);
    for (const rate of rates) runRate(k, rate, directory, report, info);
    assert.equal(report.results.length, 84);
    assert.deepEqual(fingerprints(), report.hashes, "运行期间文件变更");
  } catch (error) {
    report.error = String(error);
  }
  const failed = report.results
    .filter((r) => r.exitCode)
    .map(({ cellId, failures, checks, metrics, error }) => ({
      cellId,
      failures,
      checks,
      primaryDb: metrics?.primaryDb,
      error,
    }));
  const worst = {};
  for (const row of report.results)
    for (const key of ["marginDb", "increaseDb"]) {
      const value = row.checks?.[key],
        name = `${row.id}.${key}`;
      if (Number.isFinite(value) && (!worst[name] || value < worst[name].value))
        worst[name] = { cellId: row.cellId, value, primaryDb: row.metrics.primaryDb };
    }
  const exitCode = report.error ? 2 : Number(failed.length > 0);
  const summary = {
    status: exitCode === 2 ? "BLOCKED" : exitCode ? "FAIL" : "DIAGNOSTIC",
    exitCode,
    completed: report.results.length,
    failed: failed.length,
    worst,
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - start,
  };
  write(path.join(directory, "result.json"), { ...report, ...summary });
  print({ ...summary, directory, failures: failed, error: report.error });
  process.exitCode = exitCode;
}
if (process.argv[1] && path.relative(process.argv[1], import.meta.filename) === "") await main();
