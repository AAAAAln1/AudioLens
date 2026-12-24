import assert from "node:assert/strict";
import { test } from "node:test";
import { recomputeT02 } from "../../../scripts/live/judges/t02.mjs";

const RATE = 48000;
const MS = 1e6;
const SILENT = 10 ** (-90 / 20);

// 仅用于离线自证。每个标记携带独立编号的双极性编码。
function capture(markerId, difference) {
  const probeWaveform = [
    1,
    1,
    -1,
    1,
    -1,
    -1,
    1,
    ...Array.from({ length: 12 }, (_, i) => (markerId & (1 << i) ? 1 : -1)),
  ];
  const channel = (start) => [
    ...Array(start).fill(0),
    ...probeWaveform.map((x) => x * 0.25),
    ...Array(Math.abs(difference) - start).fill(0),
  ];
  return {
    markerId,
    sampleRateHz: RATE,
    probeWaveform,
    referenceWaveform: channel(Math.max(0, -difference)),
    outputWaveform: channel(Math.max(0, difference)),
  };
}

function receipt(kind, controlId, latencyNs) {
  const requestMonotonicNs = controlId * 200 * MS;
  return { kind, controlId, requestMonotonicNs, acceptedMonotonicNs: requestMonotonicNs + latencyNs };
}

function fixture(offset = 2) {
  const controlMarkers = Array.from({ length: 10000 }, (_, i) => ({
    controlId: i + 1,
    kind: "gain",
    inputMonotonicNs: i * 100 * MS,
    outputChangeMonotonicNs: (i * 100 + 20) * MS,
    appliedMonotonicNs: (i * 100 + 90) * MS,
    beforeDb: i % 2,
    afterDb: (i + 1) % 2,
  }));
  controlMarkers.push(
    {
      controlId: 10001,
      kind: "mute",
      requestMonotonicNs: 1e12,
      firstFrameMonotonicNs: 1e12,
      sampleRateHz: RATE,
      preMutePeak: 0.25,
      digitalPeaks: [...Array(1440).fill(0.1), ...Array(48).fill(SILENT)],
    },
    receipt("query", 10002, 100 * MS),
    receipt("write", 10003, 100 * MS),
  );
  return {
    mode: "fixture",
    path: "ndShortP0P1",
    expectedCounts: { delay: 1000, gain: 10000, mute: 1, query: 1, write: 1 },
    calibration: capture(0, offset),
    delayMarkers: Array.from({ length: 1000 }, (_, i) => capture(i + 1, offset)),
    controlMarkers,
  };
}

function rejects(data, pattern) {
  assert.throws(() => recomputeT02(data), { code: "INVALID_EVIDENCE", message: pattern });
}

test("T02 fixture measures 0, 1, 127 and 4800 frames with signed channel calibration", () => {
  for (const offset of [-3, 0, 2]) {
    const data = fixture(offset);
    for (const frames of [0, 1, 127, 4800]) {
      data.delayMarkers[999] = capture(1000, frames + offset);
      const result = recomputeT02(data);
      assert.equal(result.mode, "fixture");
      assert.equal(result.calibration.frames, offset);
      assert.equal(result.delay.max, (frames * 1000) / RATE);
      assert.equal(result.delay.p50, 0);
      assert.equal(result.pass, frames <= 127);
      assert.equal(result.markerCount, 1000);
      assert.equal(result.markerConfidence.length, 1000);
      assert.ok(result.markerConfidence.every((x) => x >= 0.9 && x <= 1));
    }
  }
});

test("T02 fixture rejects incomplete overlap, weak or ambiguous peaks and invalid calibration", () => {
  const data = fixture();
  const row = data.delayMarkers[0];
  const original = row.outputWaveform;
  row.confidence = 1;
  for (const value of [0, 1]) {
    row.outputWaveform = Array(original.length).fill(value);
    rejects(data, /outputWaveform.*confidence/);
  }
  row.outputWaveform = [...Array(original.length - 1).fill(0), 1];
  rejects(data, /outputWaveform.*confidence/);
  row.outputWaveform = original.slice(1);
  rejects(data, /unequal/);
  row.outputWaveform = [...original, ...original];
  row.referenceWaveform.push(...Array(original.length).fill(0));
  row.maxDelayFrames = 2;
  rejects(data, /ambiguous/);
  row.outputWaveform[original.length * 2 - 1] = NaN;
  rejects(data, /finite sample/);
  data.delayMarkers[0] = capture(1, 1);
  rejects(data, /negative calibrated/);
  data.delayMarkers[0] = { ...data.calibration, markerId: 1 };
  rejects(data, /duplicate probe/);
  data.calibration.outputWaveform.fill(0);
  rejects(data, /calibration.outputWaveform.*confidence/);
  data.calibration = { sampleRateHz: RATE, frames: 0 };
  rejects(data, /calibration.probeWaveform/);
});

test("T02 fixture rejects missing, duplicate and rate-mismatched physical markers", () => {
  const data = fixture();
  data.delayMarkers[1].sampleRateHz = 44100;
  rejects(data, /sampleRateHz/);
  data.delayMarkers[1] = data.delayMarkers[0];
  rejects(data, /markerId/);
  data.delayMarkers[1] = { ...data.delayMarkers[0], markerId: 2 };
  rejects(data, /duplicate probe/);
  data.delayMarkers.pop();
  data.expectedCounts.delay = 999;
  rejects(data, /1000/);
  data.expectedCounts.delay = 1001;
  data.delayMarkers.push(capture(1000, 2));
  rejects(data, /planned markers/);
});

test("T02 fixture uses nearest ranks for jitter including a single frame over budget", () => {
  const data = fixture();
  for (let i = 989; i < 1000; i += 1) data.delayMarkers[i] = capture(i + 1, 243);
  assert.equal(recomputeT02(data).pass, false);
  data.delayMarkers[989] = capture(990, 242);
  const result = recomputeT02(data);
  assert.equal(result.jitter.p99MinusP50Ms, 5);
  assert.equal(result.pass, true);
});

test("T02 fixture requires all control kinds, valid transitions and sequential gain application", () => {
  const data = fixture();
  const rows = data.controlMarkers;
  for (const kind of ["gain", "mute", "query", "write"]) {
    const remaining = rows.filter((row) => row.kind !== kind).map((row, i) => ({ ...row, controlId: i + 1 }));
    rejects({ ...data, controlMarkers: remaining }, new RegExp(`controlMarkers.${kind}`));
  }
  const second = rows[1];
  for (const [patch, pattern] of [
    [{ controlId: 1 }, /controlId/],
    [{ inputMonotonicNs: 89 * MS }, /previous application/],
    [{ inputMonotonicNs: undefined, acceptedMonotonicNs: 100 * MS }, /inputMonotonicNs/],
    [{ afterDb: 1 }, /transition/],
    [{ kind: undefined }, /kind/],
    [{ outputChangeMonotonicNs: 99 * MS }, /backwards/],
    [{ pass: true }, /self-reported/],
  ]) {
    rows[1] = { ...second, ...patch };
    rejects(data, pattern);
  }
  data.controlMarkers = rows.slice(0, 9999);
  data.controlMarkers[1] = second;
  data.controlMarkers[0].outputChangeMonotonicNs = 0;
  data.controlMarkers[0].appliedMonotonicNs = 0;
  second.inputMonotonicNs = 0;
  rejects(data, /previous application/);
  second.inputMonotonicNs = 100 * MS;
  data.expectedCounts.gain = 9999;
  rejects(data, /controlMarkers.gain/);
});

test("T02 fixture counts gain from input even with late acceptance and rejects one ns over either percentile", () => {
  for (const [count, limit] of [
    [501, 50],
    [101, 80],
  ]) {
    const data = fixture();
    for (const row of data.controlMarkers.slice(0, count)) {
      row.acceptedMonotonicNs = row.inputMonotonicNs + 40 * MS;
      row.outputChangeMonotonicNs = row.inputMonotonicNs + limit * MS + 1;
    }
    assert.equal(recomputeT02(data).pass, false);
    data.controlMarkers[0].outputChangeMonotonicNs -= 1;
    const result = recomputeT02(data);
    assert.equal(result.pass, true);
    assert.equal(result.controlByKind.gain.sampleCount, 10000);
  }
});

test("T02 separates driver acknowledgement and envelope arrival in either order", () => {
  const data = fixture();
  data.controlMarkers[0].appliedMonotonicNs = 4 * MS;
  assert.equal(recomputeT02(data).controlByKind.gain.p50, 20);
  data.controlMarkers[1].inputMonotonicNs = 10 * MS;
  rejects(data, /previous application/);
  data.controlMarkers[1].inputMonotonicNs = 100 * MS;
  data.controlMarkers[0].beforeDb = 25;
  rejects(data, /invalid gain transition/);
});

test("T02 fixture separates query and write receipts even when pooled p99 would hide the slow kind", () => {
  for (const kind of ["query", "write"]) {
    const data = fixture();
    const other = kind === "query" ? "write" : "query";
    const slow = data.controlMarkers.find((row) => row.kind === kind);
    slow.acceptedMonotonicNs += 1;
    for (let i = 0; i < 100; i += 1) data.controlMarkers.push(receipt(other, 10004 + i, MS));
    data.expectedCounts[other] += 100;
    const result = recomputeT02(data);
    assert.equal(result.pass, false);
    assert.equal(result.controlByKind[kind].p99, 100.000001);
    delete slow.acceptedMonotonicNs;
    rejects(data, /acceptedMonotonicNs/);
  }
});

test("T02 fixture checks sustained -90 dBFS from request and counts a single late frame", () => {
  const data = fixture();
  const mute = data.controlMarkers[10000];
  mute.digitalPeaks[0] = 0;
  assert.equal(recomputeT02(data).controlByKind.mute.max, 30);
  mute.firstFrameMonotonicNs += 1;
  assert.equal(recomputeT02(data).pass, false);
  mute.firstFrameMonotonicNs += MS;
  rejects(data, /first digital frame/);
  mute.firstFrameMonotonicNs = mute.requestMonotonicNs;
  mute.digitalPeaks[1440] = SILENT * 1.001;
  assert.equal(recomputeT02(data).pass, false);
  mute.digitalPeaks.fill(0.1);
  rejects(data, /-90 dBFS/);
  mute.digitalPeaks.length = 1440;
  rejects(data, /digitalPeaks/);
  delete mute.requestMonotonicNs;
  rejects(data, /requestMonotonicNs/);
});
