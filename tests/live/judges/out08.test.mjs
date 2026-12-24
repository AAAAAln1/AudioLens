import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { recomputeOut08, recomputeOut08BoundarySelftest } from "../../../scripts/live/judges/out08.mjs";

// 纯内存替身；不写证据、不接设备，正式见证绝不能用此方法构造。
function synthetic(face = "W", client = "chrome") {
  const cellId = `OUT08_T01+T11+T12+T14_intermittent_H2_${face}_${client}_P2_180cycles_wired_48000_actual_1`;
  const cell = {
    cellId,
    group: "OUT08",
    tests: ["T01", "T11", "T12", "T14"],
    machine: "H2",
    face,
    client,
    graph: "P2",
    input: "180cycles",
    layout: "wired",
    rate: 48000,
    period: "actual",
    round: 1,
    seconds: 10800,
    requirementIds: ["OUT08"],
  };
  const raw = {
    test: "T14",
    mode: "physical",
    version: 1,
    sampleRateHz: 48000,
    cellId,
    round: 1,
    runId: "unit-only",
    candidateId: "unit",
    matrixHash: "matrix",
    specHash: "spec",
    budgetHash: "budget",
    fingerprint: "host",
    spans: [],
  };
  const proof = {
    source: "physical",
    runId: raw.runId,
    cellId,
    sampleRateHz: 48000,
    channels: 2,
    resampling: false,
    smoothingFrames: "0",
    tailFrames: "0",
    latencyFrames: "64",
    elapsedMonotonicMs: 10800000,
    engineIds: ["unit-engine"],
    captures: [],
  };
  for (let i = 0; i < 180; i++) {
    const action = ["pause", "zero", "mute"][i % 3];
    for (const [op, a, b] of [
      ["play", 0, 30],
      [action, 30, 40],
      ["resume", 40, 60],
    ]) {
      const start = (i * 60 + a) * 48000;
      const end = (i * 60 + b) * 48000;
      const skipped = Math.ceil(i / 3) * 480000;
      const source = start - skipped - (action === "pause" && a === 40 ? 480000 : 0);
      const silent = a === 30;
      const gain = op === "mute" ? 0 : 1;
      raw.spans.push({
        action: op,
        appliedFrame: String(start),
        sourceStart: String(source),
        sourceEnd: String(end - skipped - (action === "pause" && b >= 40 ? 480000 : 0)),
        graphStart: String(start),
        graphEnd: String(end),
        busStart: String(start),
        busEnd: String(end),
        processedFrames: String(end - start),
        engineId: "unit-engine",
        inputPeak: silent && gain ? [0, 0] : [0.6, 0.5],
        outputPeak: silent ? [0, 0] : [0.4, 0.3],
        gainMin: gain,
        gainMax: gain,
      });
      proof.captures.push([
        {
          start: String(start + 64),
          end: String(end + 64),
          left: silent ? null : `left:${source}`,
          right: silent ? null : `right:${source}`,
        },
      ]);
    }
  }
  proof.sha256 = digest(raw);
  return { cell, raw, proof };
}

function digest(raw) {
  return createHash("sha256").update(JSON.stringify(raw)).digest("hex");
}

function judge({ raw, cell, proof }) {
  return recomputeOut08(raw, cell, new Map([[cell.cellId, proof]]));
}

test("OUT08 synthetic full rotation and calibrated stereo markers, four supported cell identities", () => {
  for (const pair of [
    ["W", "chrome"],
    ["W", "msedge"],
    ["N", "local"],
    ["D", "webview2"],
  ]) {
    const result = judge(synthetic(...pair));
    assert.equal(result.sampleCount, 180);
    assert.equal(result.pass, true);
    assert.ok(result.checks.every((row) => Number.isFinite(row.actual) && row.pass));
  }
});

const original = synthetic();
for (const [metric, change] of [
  [
    "staleBlocks",
    ({ proof }) => {
      const runs = proof.captures[539];
      const split = String(Number(runs[0].end) - 128);
      runs.push({ ...proof.captures[0][0], start: split, end: runs[0].end });
      runs[0].end = split;
    },
  ],
  [
    "firstFrameErrors",
    ({ proof }) => {
      proof.captures[2][0].right = "right:1440001";
    },
  ],
  [
    "silentPeakDbfs",
    ({ raw }) => {
      raw.spans[7].outputPeak[1] = 10 ** (-89.999 / 20);
    },
  ],
  [
    "positionErrors",
    ({ raw }) => {
      raw.spans[539].graphEnd = "0";
    },
  ],
  [
    "positionErrors",
    ({ raw }) => {
      raw.spans[1].sourceEnd = "1920000";
    },
  ],
  [
    "positionErrors",
    ({ raw }) => {
      raw.spans[4].sourceEnd = raw.spans[4].sourceStart;
    },
  ],
  [
    "positionErrors",
    ({ raw }) => {
      raw.spans[7].busEnd = "0";
    },
  ],
  [
    "commandErrors",
    ({ raw }) => {
      raw.spans[2].appliedFrame = "1920001";
    },
  ],
  [
    "commandErrors",
    ({ raw }) => {
      raw.spans[4].action = "pause";
    },
  ],
  [
    "gainErrors",
    ({ raw }) => {
      raw.spans[8].gainMin = 0;
    },
  ],
  [
    "gainErrors",
    ({ raw }) => {
      raw.spans[7].gainMax = 1;
    },
  ],
  [
    "inputErrors",
    ({ raw }) => {
      raw.spans[4].inputPeak[0] = 0.1;
    },
  ],
  [
    "inputErrors",
    ({ raw }) => {
      raw.spans[7].inputPeak = [0, 0];
    },
  ],
  [
    "processingErrors",
    ({ raw }) => {
      raw.spans[7].processedFrames = "0";
    },
  ],
  [
    "processingErrors",
    ({ raw }) => {
      raw.spans[8].engineId = "another";
    },
  ],
  [
    "engineRestarts",
    ({ proof }) => {
      proof.engineIds.push("another");
    },
  ],
  [
    "captureDiscontinuities",
    ({ proof }) => {
      proof.captures[2][0].end = "2880063";
    },
  ],
  [
    "silenceLeaks",
    ({ proof }) => {
      proof.captures[7][0].left = "left:0";
    },
  ],
  [
    "elapsedMonotonicMs",
    ({ proof }) => {
      proof.elapsedMonotonicMs--;
    },
  ],
]) {
  test(`OUT08 fresh copy rejects ${metric}: ${change}`, () => {
    const copy = structuredClone(original);
    change(copy);
    // 隔离业务判据，不能只靠散列失配拒绝。
    copy.proof.sha256 = digest(copy.raw);
    const result = judge(copy);
    assert.equal(result.pass, false);
    assert.deepEqual(
      result.checks.filter((x) => !x.pass).map((x) => x.metric),
      [metric],
    );
  });
}

test("OUT08 refuses missing, fixture, unsupported or conflicting evidence", () => {
  const { raw, cell, proof } = original;
  assert.equal(recomputeOut08(raw, cell), null);
  for (const patch of [
    { proof: undefined },
    { proof: { ...proof, source: "fixture" } },
    { raw: { ...raw, mode: "fixture" } },
    { cell: { ...cell, input: "branch" } },
    { proof: { ...proof, resampling: true } },
    { proof: { ...proof, captures: [] } },
  ])
    assert.equal(judge({ ...original, ...patch }), null);
  assert.throws(() => judge({ ...original, raw: { ...raw, pass: true } }), /raw.pass/);
  assert.throws(() => judge({ ...original, proof: { ...proof, runId: "other" } }), /identity/);
  assert.throws(() => judge({ ...original, proof: { ...proof, sha256: "unbound" } }), /sha256/);
  const copy = structuredClone(original);
  copy.raw.spans[0].sourceStart = 0;
  copy.proof.sha256 = digest(copy.raw);
  assert.throws(() => judge(copy), /sourceStart/);
});

test("OUT08 simulated crossings keep all five frame representations lossless and isolated", () => {
  const rows = [2147483648n, 4294967296n, 9007199254740992n]
    .flatMap((n) => [n - 1n, n, n + 1n].map(String))
    .map((read) => ({ read, write: read, event: read, json: read, project: read }));
  const fixture = JSON.parse(JSON.stringify({ mode: "fixture", rows }));
  assert.deepEqual(recomputeOut08BoundarySelftest(fixture), { mode: "fixture", pass: true });
  assert.equal(recomputeOut08BoundarySelftest({ ...fixture, mode: "physical" }), null);
  assert.equal(judge({ ...original, raw: fixture }), null);
  for (const key of Object.keys(rows[0])) {
    const copy = structuredClone(fixture);
    copy.rows[8][key] = String(Number(rows[8][key]));
    assert.throws(() => recomputeOut08BoundarySelftest(copy), /boundary.rows.8/);
  }
});
