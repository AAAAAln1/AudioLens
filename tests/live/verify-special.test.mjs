import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { root, sha } from "../../scripts/live/io.mjs";
import { compile, expand } from "../../scripts/live/matrix.mjs";
import { supportsT04, supportsT09, supportsOut08 } from "../../scripts/live/judges/index.mjs";
import { compareMetric, evaluateRaw, unsupported } from "../../scripts/live/verify-cells.mjs";

const cells = expand(compile(fs.readFileSync(path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md"), "utf8")));
const identity = {
  runId: "unit",
  candidateId: "candidate",
  matrixHash: "matrix",
  specHash: "spec",
  budgetHash: "budget",
};
const manifest = { ...identity, machine: { fingerprint: "host" } };
function header(test, { cellId, round }) {
  return { ...identity, cellId, round, fingerprint: "host", test, version: 1, mode: "physical" };
}

test("partial registration never clears unsupported cells with the same test id", () => {
  for (const [id, supports] of [
    ["T04", supportsT04],
    ["T09", supportsT09],
    ["T14", supportsOut08],
  ]) {
    const cell = cells.find(supports);
    assert.ok(cell);
    const other = { ...cell, group: "F01" };
    assert.equal(unsupported([cell]).includes(id), false);
    assert.ok(unsupported([cell, other]).includes(id));
    assert.equal(evaluateRaw(id, header(id, other), other, manifest), null);
    for (const mode of ["fixture", "simulation"]) {
      assert.throws(() => evaluateRaw(id, { ...header(id, cell), mode }, cell, manifest), /fixture/);
    }
  }
  assert.ok(unsupported(cells).includes("T14"));
  assert.equal(cells.filter(supportsOut08).length, 4);
});

test("T04 requires human input and independent role records", () => {
  const cell = cells.find(supportsT04);
  const raw = { ...header("T04", cell), mode: "human", face: cell.face, client: cell.client };
  for (const role of "enrollment consent materials loudness presentation ballots sessions monitoring".split(" "))
    raw[role] = [];
  const judge = (patch, proofs) => evaluateRaw("T04", { ...raw, ...patch }, cell, manifest, undefined, proofs);
  assert.equal(judge({}), null);
  assert.throws(() => judge({ mode: "physical" }), /T04.mode/);
  assert.throws(() => judge({}, new Map([["T04:consent", {}]])), /T04:consent/);
});

test("T14 only consults independent OUT08 capture on the matching intermittent cell", () => {
  const cell = cells.find(supportsOut08);
  const raw = { ...header("T14", cell), sampleRateHz: cell.rate, spans: [] };
  const proof = {
    cellId: cell.cellId,
    runId: raw.runId,
    source: "physical",
    sampleRateHz: 48000,
    channels: 2,
    resampling: false,
    smoothingFrames: "0",
    tailFrames: "0",
    latencyFrames: "64",
    sha256: "forged",
    engineIds: ["unit"],
    elapsedMonotonicMs: 10800000,
    captures: Array.from({ length: 540 }, () => [{}]),
  };
  const proofs = new Map([[cell.cellId, proof]]);
  assert.equal(evaluateRaw("T14", raw, cell, manifest, { witnesses: proofs }), null);
  assert.equal(evaluateRaw("T14", { ...raw, witnesses: proofs }, cell, manifest), null);
  assert.equal(evaluateRaw("T14", raw, { ...cell, seconds: 1 }, manifest, undefined, proofs), null);
  assert.throws(() => evaluateRaw("T14", raw, cell, manifest, undefined, proofs), /witness.sha256/);
});

test("T09 checks per-test counts, receipts, integrity and nested metrics", () => {
  const cell = cells.find((c) => c.group === "F05" && supportsT09(c));
  const raw = { ...header("T09", cell), face: cell.face, trials: [] };
  const state = { mic: false, config: "user", output: "a", mute: false };
  // 只在内存中模拟独立回执，不写入正式证据。
  const proofs = new Map();
  for (let number = 1; number <= 30; number++) {
    const fault = "graphRejected";
    const events = [
      ["baseline", state],
      ["activeGraph", "g"],
      ["inject", fault],
      ["prompt", fault],
      ["switchError", "preflight"],
      ["graphReadback", "g"],
      ["finish", state],
    ].map(([name, value], i) => [i + 1, i, 1, i * 48, name, value]);
    const row = { id: `trial-${number}`, number, fault, events };
    raw.trials.push(row);
    proofs.set(row.id, {
      source: "physical",
      cellId: raw.cellId,
      runId: raw.runId,
      sha256: sha(JSON.stringify(row)),
      injection: "automated",
      instance: "test",
      volume: "test",
      receiptId: `receipt-${number}`,
    });
  }
  const judge = (report) => evaluateRaw("T09", raw, cell, manifest, report, proofs);
  assert.equal(evaluateRaw("T09", raw, cell, manifest, { witnesses: proofs }), null);
  assert.throws(() => evaluateRaw("T09", { ...raw, witnesses: proofs }, cell, manifest), /T09.raw/);
  const result = judge({ sampleCount: 200, sampleCounts: { T09: 30 } });
  assert.equal(result.sampleCount, 30);
  assert.throws(() => judge({ sampleCount: 30, sampleCounts: { T09: 29 } }), /样本量/);
  assert.throws(() => judge({ sampleCount: 29 }), /样本量/);
  const metric = { name: "T09.graphRejected.1.promptMs", actual: 1, threshold: 1000, direction: "<=" };
  const computed = new Map([["T09", result]]);
  assert.equal(compareMetric(metric, computed), true);
  assert.throws(() => compareMetric({ ...metric, actual: 0 }, computed), /复算不一致/);
  proofs.get("trial-2").receiptId = "receipt-1";
  assert.throws(() => judge(), /T09.trial-2/);
  proofs.get("trial-1").sha256 = "forged";
  assert.throws(() => judge(), /T09.trial-1/);
});
