import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { endianness } from "node:os";
import { createHash } from "node:crypto";
import { findLatestRun } from "./candidate.mjs";
import { root, hash, sha, read, write, safe, now, print } from "./io.mjs";
import { vowels, vowel, limits, measure, pitchError, decay, check, outcome } from "./k-voice-judge.mjs";

const wasm = "src/workers/live/audiolens_live.wasm";
const spec = "../AudioLens_Live_全功能开发与验收规范.md";
const matrix = "tests/live/matrix.v1.json",
  budget = "config/live-budget.v1.json";
const rates = [44100, 48000, 96000],
  shifts = [-12, -4, 4, 12],
  factors = [0.75, 0.9, 1.1, 1.35],
  times = [0.1, 1.2, 4];
function fingerprints() {
  return Object.fromEntries(
    [
      wasm,
      spec,
      matrix,
      budget,
      "config/live-dsp.json",
      "src/core/live/voiceCopy.ts",
      "src/core/live/segments.ts",
      "scripts/live/k-voice.mjs",
      "scripts/live/k-voice-judge.mjs",
      "scripts/live/io.mjs",
      "scripts/live/candidate.mjs",
      "package.json",
    ].map((p) => [p, hash(p)]),
  );
}

// 走生产分段读写，另一个实例只读取声明值，不提供任何声学参考。
async function render(k, row, pcm, options, timeline = false) {
  const { rate } = row;
  const fx = new WebAssembly.Instance(k.module).exports;
  const p = { ...k.voicePreset(options.preset), ...options };
  row.params = p;
  const id = fx.fx_create(rate, k.voiceNames.indexOf(p.preset), p.semitones, p.formant, p.wet, p.decay, p.hz, p.depth);
  assert.ok(id && fx.fx_render(id, 1));
  row.latency = fx.fx_latency(id);
  row.tail = p.tail ? fx.fx_tail(id) : 0;
  row.inputFrames = timeline ? 600 * rate : pcm.length;
  row.inputHash = sha(pcm);
  const source = {
    meta: { sampleRate: rate, totalSamples: row.inputFrames, channels: 2 },
    async read(at, n) {
      const data = timeline ? pcm : pcm.subarray(at, at + n);
      assert.equal(data.length, n);
      return [data, data];
    },
  };
  const result = await k.voiceCopy(k.module, source, p, "development");
  row.outputFrames = result.meta.totalSamples;
  row.lengthError = row.outputFrames - row.tail - row.inputFrames;
  if (timeline) check(row, "frames", row.lengthError, limits.frames);
  const h = createHash("sha256");
  let markerError = 0,
    frames = 0;
  const output = timeline ? null : [new Float32Array(row.outputFrames), new Float32Array(row.outputFrames)];
  for (let at = 0; at < row.outputFrames; at += rate) {
    const pair = await result.read(at, rate);
    frames += pair[0].length;
    for (const [channel, data] of pair.entries()) {
      h.update(data);
      if (output) output[channel].set(data, at);
      else if (at < row.inputFrames) {
        let peak = 0;
        for (let i = 1; i < data.length; i++) if (Math.abs(data[i]) > Math.abs(data[peak])) peak = i;
        markerError = Math.max(markerError, Math.abs(peak - 127));
        if (Math.abs(data[peak]) < 0.01) row.blocked.push(`missing marker ${at}:${channel}`);
      }
    }
  }
  assert.equal(frames, row.outputFrames);
  assert.equal(sha(pcm), row.inputHash);
  result.dispose();
  row.outputHash = h.digest("hex");
  if (timeline) row.maxMarkerOffsetFrames = markerError;
  return output;
}
function calibrate(rate, fixture, formants) {
  const pcm = vowel(rate, fixture);
  const measured = measure(pcm, rate, formants);
  const cents = pitchError(measured, fixture.f0);
  const reference = { fixture, hash: sha(pcm), measured, cents, pitchValid: cents !== null && cents < 3 };
  if (formants)
    for (const key of ["f1", "f2"]) reference[key + "Valid"] = Math.abs(measured[key] / fixture[key] - 1) < 0.02;
  return reference;
}
async function voice(k, row, fixture, pcm, untreated, semitones, formant) {
  const isolate = formant !== 1;
  const target = {
    ...fixture,
    f0: fixture.f0 * 2 ** (semitones / 12),
    f1: fixture.f1 * formant,
    f2: fixture.f2 * formant,
  };
  row.untreated = untreated;
  row.control = calibrate(row.rate, target, isolate);
  const [left, right] = await render(k, row, pcm, { preset: "broadcast", semitones, formant });
  assert.equal(sha(left), sha(right));
  const measured = measure(left, row.rate, isolate);
  row.measured = measured;
  const valid = untreated.pitchValid && row.control.pitchValid;
  check(
    row,
    "f0Cents",
    valid ? pitchError(measured, target.f0) : null,
    isolate ? limits.driftCents : limits.pitchCents,
  );
  if (isolate)
    for (const key of ["f1", "f2"]) {
      const usable = untreated[key + "Valid"] && row.control[key + "Valid"] && measured[key];
      check(
        row,
        key + "Relative",
        usable ? measured[key] / untreated.measured[key] / formant - 1 : null,
        limits.formantRelative,
      );
    }
}
async function reverb(k, row, seconds) {
  const { rate } = row;
  const reference = Float32Array.from(
    { length: Math.ceil(2 * seconds * rate) },
    (_, i) => 0.001 ** (i / rate / seconds),
  );
  row.control = decay(reference, reference, rate);
  const impulse = new Float32Array(2039);
  impulse[impulse.length - 1] = 0.1;
  const output = await render(k, row, impulse, { preset: "reverb", decay: seconds, wet: 100 });
  row.measured = decay(...output, rate);
  const valid = Math.abs(row.control.rt60 / seconds - 1) < 0.01 && row.measured.rt60;
  check(row, "rt60Relative", valid ? row.measured.rt60 / seconds - 1 : null, limits.rt60Relative);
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
  const directory = fs.mkdtempSync(safe(run, "review/k-voice-"));
  print({ directory });
  const info = { runId, specHash, matrixHash, budgetHash, candidateId, official: false, face: "W", source: "fixture" };
  const report = {
    ...info,
    startedUtc: now(),
    command: process.argv,
    node: process.version,
    scope:
      "T03 F14 offline voiceCopy only; synthetic stationary vowels, no licensed human voice, native parity, other presets or perceptual claims",
    rates,
    shifts,
    factors,
    times,
    vowels,
    limits,
    fixtureVersion: 1,
    methods: [
      "Seven 100ms windows starting at 200ms; median absolute cents via normalized correlation (40-320 Hz, >=0.65, >=5 valid); ambiguous periodicity can cause octave errors.",
      "Smoothed harmonic power maxima in fixed 250-1050 and 1100-3100 Hz bands; not LPC. Competing peaks and sparse harmonics may bias estimates. Compare to untreated measured peaks. Unprocessed target controls must resolve within 3 cents / 2% or affected metric blocked.",
      "Wet impulse, stereo Schroeder T30 (-5..-35 dB, >=25 dB span, R²>=0.95); exponential control within 1% required.",
      "10 min reverb only, 20% wet, repeated 1s impulse at frame 127. Input hash covers one period. Production drops declared latency; subtract declared tail. Marker offsets informational, not pitch-path drift.",
      "Output hash: SHA256 over aligned stereo float32 LE, L then R per second including tail.",
    ],
    results: [],
  };
  async function cell(rate, label, fn) {
    const row = {
      ...info,
      cellId: `W-T03-F14-${rate}-${label}`,
      rate,
      startedUtc: now(),
      checks: {},
      failures: [],
      blocked: [],
    };
    try {
      await fn(row);
    } catch (e) {
      row.blocked.push(String(e).slice(0, 500));
    }
    Object.assign(row, outcome([row]), { endedUtc: now() });
    write(path.join(directory, row.cellId + ".json"), row);
    report.results.push(row);
  }
  try {
    report.hashes = fingerprints();
    assert.equal(report.hashes[spec], specHash);
    assert.equal(report.hashes[matrix], matrixHash);
    assert.equal(report.hashes[budget], budgetHash);
    const bytes = fs.readFileSync(wasm);
    assert.equal(sha(bytes), read("config/live-dsp.json").sha256);
    assert.equal(sha(bytes), report.hashes[wasm]);
    const k = { ...(await import("../../src/core/live/voiceCopy.ts")), module: new WebAssembly.Module(bytes) };
    write(path.join(directory, "START.json"), report);
    for (const rate of rates) {
      for (const fixture of vowels) {
        const pcm = vowel(rate, fixture),
          untreated = calibrate(rate, fixture, true);
        for (const s of shifts)
          await cell(rate, `${fixture.id}-pitch-${s}`, (row) => voice(k, row, fixture, pcm, untreated, s, 1));
        for (const f of factors)
          await cell(rate, `${fixture.id}-formant-${f}`, (row) => voice(k, row, fixture, pcm, untreated, 0, f));
      }
      for (const t of times) await cell(rate, `reverb-${t}`, (row) => reverb(k, row, t));
    }
    for (const rate of rates)
      await cell(rate, "timeline", (row) => {
        const pcm = new Float32Array(rate);
        pcm[127] = 0.1;
        return render(k, row, pcm, { preset: "reverb" }, true);
      });
    assert.equal(report.results.length, 60);
    assert.deepEqual(fingerprints(), report.hashes);
  } catch (e) {
    report.error = String(e).slice(0, 1200);
  }
  const summary = {
    ...outcome(report.error ? [] : report.results),
    completed: report.results.length,
    failed: report.results.filter((r) => r.failures.length).length,
    blocked: report.results.filter((r) => r.blocked.length).length,
    endedUtc: now(),
  };
  write(path.join(directory, "result.json"), { ...report, ...summary });
  print({
    ...summary,
    directory,
    error: report.error,
    issues: report.results
      .filter((r) => r.exitCode)
      .map(({ cellId, checks, blocked }) => ({ cellId, checks, blocked })),
  });
  process.exitCode = summary.exitCode;
}
if (process.argv[1] && path.relative(process.argv[1], import.meta.filename) === "")
  await main().catch((e) => {
    print({ status: "BLOCKED", error: String(e) });
    process.exitCode = 2;
  });
