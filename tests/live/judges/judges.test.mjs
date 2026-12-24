import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  FAULT_TYPES,
  detectFaults,
  EvidenceError,
  recomputeT01,
  recomputeT02,
  recomputeT12,
  recomputeT14,
  summarize,
} from "../../../scripts/live/judges/index.mjs";

function callbackEvidence(ratios = [0.1, 0.2, 0.3]) {
  return {
    profile: "P1",
    samples: ratios.map((ratio, index) => ({
      startMonotonicNs: index * 1e9,
      endMonotonicNs: index * 1e9 + ((ratio * 128) / 48000) * 1e9,
      frameCount: 128,
      sampleRateHz: 48000,
    })),
    discontinuities: [],
  };
}

function sourceFrames(count = 100) {
  return Array.from({ length: count }, (_, index) => [Math.sin(index / 5) * 0.25, Math.cos(index / 7) * 0.2]);
}

function t14Fixture() {
  return {
    fixture: true,
    version: "live-6.3-fixture-v1",
    exitCode: 0,
    sampleRateHz: 48000,
    records: [
      {
        id: "fixture-1",
        roundId: "round-1",
        sourceVersion: "live-6.3-fixture-v1",
        durationSeconds: 1,
        sampleRateHz: 48000,
        rawFiles: ["raw/fixture-1.json"],
        rawSamples: [{ value: 1 }, { value: 2 }],
      },
    ],
  };
}

test("percentiles use nearest-rank raw samples", () => {
  assert.deepEqual(summarize([1, 2, 3, 4]), { sampleCount: 4, p50: 2, p95: 4, p99: 4, p99_9: 4, max: 4 });
});

test("T01 computes ratio from monotonic clock and frame count", () => {
  const result = recomputeT01(callbackEvidence());
  assert.equal(result.pass, true);
  assert.ok(Math.abs(result.statistics.p99 - 0.3) < 1e-12);
  assert.equal(result.units.clock, "nanoseconds monotonic");
});

test("T01 rejects a missing source and detects a deadline miss", () => {
  assert.throws(
    () =>
      recomputeT01({
        profile: "P1",
        samples: [{ frameCount: 128, sampleRateHz: 48000, startMonotonicNs: 0 }],
        discontinuities: [],
      }),
    EvidenceError,
  );
  const result = recomputeT01(callbackEvidence([1.01]));
  assert.equal(result.deadlineFailures, 1);
  assert.equal(result.pass, false);
});

test("T02 rejects self-reported statistics and uncalibrated evidence", () => {
  const raw = { path: "ndShortP0P1", expectedCounts: {}, delayMarkers: [], controlMarkers: [] };
  assert.throws(() => recomputeT02({ ...raw, p99: 0 }), /derived or self-reported/);
  assert.throws(() => recomputeT02(raw), /INVALID_EVIDENCE at calibration/);
});

test("T12 checks elapsed monotonic time and every frame number", () => {
  const result = recomputeT12({
    startMonotonicNs: 0,
    endMonotonicNs: 2e9,
    requiredDurationSeconds: 2,
    expectedFrames: 4,
    frameNumbers: [10, 11, 12, 13],
  });
  assert.equal(result.pass, true);
  assert.equal(result.durationSeconds, 2);
  assert.equal(
    recomputeT12({
      startMonotonicNs: 0,
      endMonotonicNs: 2e9,
      requiredDurationSeconds: 2,
      expectedFrames: 4,
      frameNumbers: [10, 11, 11, 13],
    }).pass,
    false,
  );
});

test("T14 accepts only complete raw evidence and rejects missing or derived data", () => {
  const result = recomputeT14(t14Fixture());
  assert.equal(result.pass, true);
  assert.equal(result.records[0].sampleCount, 2);
  const missingFile = t14Fixture();
  missingFile.records[0].rawFiles = [];
  assert.throws(() => recomputeT14(missingFile), /raw source files are required/);
  const derived = t14Fixture();
  derived.records[0].sampleCount = 1;
  assert.throws(() => recomputeT14(derived), /sampleCount must be computed/);
});

test("6.3 active fault self-test hits seven fault classes ten times each", () => {
  const clean = sourceFrames();
  assert.deepEqual(detectFaults(clean, clean, 1000), []);
  for (const fault of FAULT_TYPES) {
    for (let caseNumber = 0; caseNumber < 10; caseNumber += 1) {
      const output = clean.map((frame) => [...frame]);
      if (fault === "dropped-block") output.splice(20, 1);
      if (fault === "duplicate-block") output.splice(20, 0, [...output[19]]);
      if (fault === "channel-swap") [output[50][0], output[50][1]] = [output[50][1], output[50][0]];
      if (fault === "clipping") output[30][0] = 1;
      if (fault === "pause-10ms") for (let index = 0; index < 10; index += 1) output[index] = [0, 0];
      if (fault === "mute-replacement") output[30] = [0, 0];
      if (fault === "truncated-tail") output.splice(-1, 1);
      assert.ok(detectFaults(clean, output, 1000).includes(fault), `${fault} case ${caseNumber}`);
    }
  }
});

test("100 clean controls produce zero false positives", () => {
  const clean = sourceFrames();
  for (let index = 0; index < 100; index += 1) assert.deepEqual(detectFaults(clean, clean, 1000), []);
});

test("fault alignment handles multi-frame edits and an independent ten-millisecond timestamp pause", () => {
  const clean = sourceFrames(160);
  const dropped = clean.map((frame) => [...frame]);
  dropped.splice(40, 3);
  assert.ok(detectFaults(clean, dropped, 48000).includes("dropped-block"));
  const duplicated = clean.map((frame) => [...frame]);
  duplicated.splice(40, 0, ...clean.slice(40, 43).map((frame) => [...frame]));
  assert.ok(detectFaults(clean, duplicated, 48000).includes("duplicate-block"));
  const timestampsNs = clean.map((_, index) => index * 1e6 + (index >= 40 ? 10e6 : 0));
  assert.ok(
    detectFaults({ frames: clean, timestampsNs }, { frames: clean, timestampsNs }, 48000).includes("pause-10ms"),
  );
});

test("T12 validates large coverage through contiguous frame intervals", () => {
  const result = recomputeT12({
    startMonotonicNs: 1,
    endMonotonicNs: 3e9 + 1,
    requiredDurationSeconds: 3,
    expectedFrames: 2_000_000_000,
    frameRanges: [
      { startFrame: 10, endFrame: 1_000_000_010 },
      { startFrame: 1_000_000_010, endFrame: 2_000_000_010 },
    ],
  });
  assert.equal(result.pass, true);
  assert.equal(result.actualFrames, 2_000_000_000);
  assert.throws(
    () =>
      recomputeT12({
        startMonotonicNs: 0,
        endMonotonicNs: 0,
        requiredDurationSeconds: 1,
        expectedFrames: 1,
        frameRanges: [{ startFrame: 0, endFrame: 1 }],
      }),
    /duration must be positive/,
  );
});

test("T14 runs a legal fixture and fourteen negative copies in an independent process", () => {
  const child = fileURLToPath(new URL("./t14-child.mjs", import.meta.url));
  const valid = t14Fixture();
  const validRun = spawnSync(process.execPath, [child], { input: JSON.stringify(valid), encoding: "utf8" });
  assert.equal(validRun.status, 0, validRun.stderr);

  const invalidCopies = [
    (value) => {
      delete value.records;
    },
    (value) => {
      value.version = "old-fixture";
    },
    (value) => {
      value.records[0].durationSeconds = 0;
    },
    (value) => {
      value.records[0].roundId = "";
    },
    (value) => {
      value.records[0].sampleRateHz = 44100;
    },
    (value) => {
      value.records[0].rawFiles = [];
    },
    (value) => {
      value.records[0].rawSamples = [];
    },
    (value) => {
      value.records[0].average = 1;
    },
    (value) => {
      value.pass = true;
    },
    (value) => {
      value.records[0].expectedSampleCount = 3;
    },
    (value) => {
      value.records[0].sampleCount = 2;
    },
    (value) => {
      value.records[0].sourceVersion = "old-fixture";
    },
    (value) => {
      value.records.push({ ...value.records[0], id: "fixture-2", roundId: "round-1" });
    },
    (value) => {
      value.exitCode = 1;
    },
  ];
  for (const mutate of invalidCopies) {
    const evidence = t14Fixture();
    mutate(evidence);
    const run = spawnSync(process.execPath, [child], { input: JSON.stringify(evidence), encoding: "utf8" });
    assert.notEqual(run.status, 0, run.stdout);
    assert.ok(run.stderr.length > 0, "negative fixture must explain its first error");
  }
});
