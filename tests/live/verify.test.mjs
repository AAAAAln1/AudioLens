import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hash, sha, write, root } from "../../scripts/live/io.mjs";
import { compile, expand, specHash } from "../../scripts/live/matrix.mjs";
import { inspect, selectEvidence } from "../../scripts/live/verify.mjs";
import { collectCells, compareMetric, evaluateRaw } from "../../scripts/live/verify-cells.mjs";
import { stageHistory, dispatchHistory } from "../../scripts/live/verify-history.mjs";
import { selfTest } from "../../scripts/live/verify-selftest.mjs";
import { commandFor, dispatch } from "../../scripts/live/dispatch.mjs";

const candidateId = sha("test-candidate");
function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-verify-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("verify never resolves development; status distinguishes fallback and refuses a corrupt candidate", (t) => {
  const base = temporary(t);
  const pointer = (filename, runId, id) => {
    const file = path.join(base, runId, "manifest.json");
    write(file, { runId, candidateId: id });
    write(path.join(base, filename), { runId, candidateId: id, manifestHash: hash(file) });
  };
  pointer("latest.json", "dev", null);
  const choose = (op) => selectEvidence(op, { latest: true }, base);
  assert.equal(choose("verify").exitCode, 2);
  assert.equal(choose("status").development, true);
  pointer("latest-candidate.json", "frozen", candidateId);
  for (const op of ["verify", "status"]) assert.equal(choose(op).runId, "frozen");
  write(path.join(base, "frozen", "manifest.json"), {}, true);
  for (const op of ["verify", "status"]) assert.throws(() => choose(op), /清单散列/);
  for (const args of [
    { candidate: candidateId },
    { evidence: base },
    { candidate: candidateId, evidence: base, latest: true },
    { run: "dev" },
  ])
    assert.throws(() => selectEvidence("verify", args, base));
});

test("explicit bundle rejects mixed candidates and duplicate run ids in child, without editing inputs", (t) => {
  const evidence = temporary(t);
  const args = { candidate: candidateId, evidence, recompute: true };
  const file = path.join(evidence, "b", "manifest.json");
  write(path.join(evidence, "a", "manifest.json"), { candidateId, runId: "r1" });
  write(file, { candidateId: sha("another"), runId: "r2" });
  const before = hash(file);
  const result = inspect("verify", args);
  assert.equal(result.exitCode, 3);
  assert.match(result.error, /候选/);
  assert.equal(hash(file), before);
  write(file, { candidateId, runId: "r1" }, true);
  assert.match(inspect("verify", args).error, /runId/);
});

const data = compile(fs.readFileSync(path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md"), "utf8"));
const cells = expand(data);
test("all F definitions retained but OUT04 deleted from frozen cells, even with a new digest", (t) => {
  const evidence = temporary(t);
  const file = path.join(evidence, "cells.json");
  write(path.join(evidence, "requirements.json"), data.requirements);
  write(file, JSON.stringify(cells.filter((c) => c.group !== "OUT04")));
  write(path.join(evidence, "manifest.json"), {
    candidateId,
    specHash,
    runId: "r1",
    sourceHash: sha("tree"),
    createdUtc: new Date().toISOString(),
    cellsHash: hash(file),
  });
  const result = inspect("verify", { candidate: candidateId, evidence, recompute: true });
  assert.equal(result.exitCode, 3);
  assert.match(result.error, /OUT04/);
});

test("T14 self-test accepts a marked fixture and rejects 14 mutations, four OUT08 faults and eight missing outputs", () => {
  assert.deepEqual(selfTest(), { fixture: true, rejected: 26 });
});

test("real frozen cell controls T01 and T12; scenarios and non-RTL never enter numerical judges", () => {
  const cell = cells.find((c) => c.group === "X" && c.input === "loop");
  const count = cell.seconds * cell.rate;
  const { manifest } = runFor("", cell.machine);
  const report = { ...manifest, cellId: cell.cellId, fingerprint: manifest.machine.fingerprint, expectedFrames: count };
  const raw = {
    ...report,
    client: cell.client,
    round: cell.round,
    profile: cell.graph,
    mode: "physical",
    sampleRateHz: cell.rate,
    startMonotonicNs: 0,
    endMonotonicNs: cell.seconds * 1e9,
    requiredDurationSeconds: cell.seconds,
    frameRanges: [{ startFrame: 0, endFrame: count }],
  };
  const judge = (patch) => evaluateRaw("T12", { ...raw, ...patch }, cell, manifest, report);
  assert.equal(judge({}).pass, true);
  const computed = new Map([["T12", judge({})]]);
  const metric = { name: "T12.durationSeconds", actual: cell.seconds, threshold: cell.seconds, direction: ">=" };
  assert.equal(compareMetric(metric, computed), true);
  assert.equal(compareMetric({ ...metric, name: "T12.unknown" }, computed), false);
  assert.throws(() => compareMetric({ ...metric, threshold: 1 }, computed), /复算不一致/);
  assert.equal(judge({ frameRanges: [{ startFrame: 0, endFrame: count - 1 }] }).pass, false);
  for (const patch of [
    { requiredDurationSeconds: 1 },
    { mode: "fixture" },
    { fixture: true },
    { pass: true },
    { round: 2 },
    { profile: "fake" },
    { candidateId: "old" },
  ])
    assert.throws(() => judge(patch));
  const callback = {
    ...raw,
    discontinuities: [],
    samples: [{ startMonotonicNs: 0, endMonotonicNs: 1, frameCount: 1, sampleRateHz: cell.rate }],
  };
  assert.throws(
    () => evaluateRaw("T01", callback, cell, manifest, { ...report, sampleCount: 1, actualFrames: 1 }),
    /continuity/,
  );
  assert.throws(() => evaluateRaw("T11", raw, cell, manifest), /samples/);
  for (const test of ["T01", "T02", "T11", "T12", "T14"])
    assert.equal(evaluateRaw(test, raw, { ...cell, group: "F01" }, manifest, report), null);
  assert.equal(evaluateRaw("T12", raw, { ...cell, group: "OUT08" }, manifest, report), null);
});

function runFor(directory, machine = "H2") {
  const runId = "test-" + machine;
  const manifest = {
    candidateId,
    runId,
    specHash,
    matrixHash: sha("matrix"),
    budgetHash: sha("budget"),
    createdUtc: "2021-01-01T00:00:00Z",
    machine: { machine, fingerprint: sha(machine) },
  };
  return { directory, manifest, runId };
}

test("read-only union retains both machines and rejects a duplicate id and wrong machine", (t) => {
  const issues = [],
    seen = new Set(),
    expected = new Map();
  const issue = (status, reason) => issues.push({ status, reason });
  const runs = ["H1", "H2"].map((machine) => runFor(temporary(t), machine));
  for (const run of runs) {
    const { manifest: m, directory } = run;
    const cell = cells.find((c) => c.machine === m.machine.machine);
    expected.set(cell.cellId, cell);
    write(path.join(directory, "derived", cell.cellId + ".json"), {
      ...m,
      ...cell,
      fingerprint: m.machine.fingerprint,
      status: "FAIL",
    });
    collectCells(run, expected, seen, issue);
  }
  assert.equal(seen.size, 2);
  assert.deepEqual(
    issues.map((i) => i.status),
    ["FAIL", "FAIL"],
  );
  collectCells(runs[0], expected, seen, issue);
  assert.match(issues.at(-1).reason, /重复/);
  collectCells({ ...runs[0], manifest: runs[1].manifest }, expected, new Set(), issue);
  assert.match(issues.at(-1).reason, /跨机/);
});

test("dispatch validation runs before independent per-test input checks, and raw fixture is never formal", (t) => {
  const directory = temporary(t),
    run = runFor(directory);
  const cell = cells.find((c) => c.group === "RTL");
  const { cellId } = cell;
  const report = {
    ...run.manifest,
    ...cell,
    fingerprint: run.manifest.machine.fingerprint,
    command: commandFor(cell, "H2"),
    startedUtc: "2022-01-01T00:00:00Z",
    endedUtc: "2022-01-01T00:00:01Z",
    elapsedMonotonicMs: 1000,
    sampleCount: 1000,
    expectedFrames: 48000,
    actualFrames: 48000,
    exitCode: 0,
    status: "PASS",
    judgeVersion: "1",
    metrics: [
      { name: "p99", unit: "ms", formulaVersion: "1", direction: "<=", threshold: 20, actual: 1, rawRange: [0, 999] },
    ],
  };
  const rawPath = `raw/${cellId}/T02.json`,
    file = path.join(directory, rawPath);
  write(file, { fixture: true });
  report.rawFiles = [
    { path: rawPath, sha256: hash(file), bytes: fs.statSync(file).size, tool: "test", source: "physical" },
  ];
  const verify = () => {
    write(path.join(directory, "derived", cellId + ".json"), report, true);
    const issues = [];
    collectCells(run, new Map([[cellId, cell]]), new Set(), (status, reason) => issues.push({ status, reason }));
    assert.equal(issues[0].status, "INVALID_EVIDENCE");
    return issues[0].reason;
  };
  assert.match(verify(), /fixture/);
  report.exitCode = 1;
  assert.match(verify(), /退出码/);
  report.exitCode = 0;
  report.rawFiles[0].sha256 = sha("changed");
  assert.match(verify(), /散列/);
});

test("history keeps failed attempts, detects edits and does not trust a newer summary", (t) => {
  const directory = temporary(t),
    run = runFor(directory);
  const issues = [];
  const issue = (status, reason) => issues.push([status, reason]);
  const start = { runId: run.runId, stage: "L11", specHash, startedUtc: "2022-01-01T00:00:00Z", sourceHash: sha("[]") };
  run.manifest.sourceHash = start.sourceHash;
  for (const n of [1, 2]) {
    const prefix = `L11/attempt-${n}/`;
    const evidence = [
      ["START.json", start],
      ["files.json", []],
    ].map(([name, obj]) => {
      const file = path.join(directory, prefix + name);
      write(file, obj);
      return { path: prefix + name, sha256: hash(file), bytes: fs.statSync(file).size };
    });
    write(path.join(directory, prefix + "FAILED.json"), {
      ...start,
      endedUtc: "2022-01-01T00:00:01Z",
      status: n === 1 ? "FAIL" : "BLOCKED",
      evidence,
    });
  }
  const stages = () => stageHistory(run, [{ id: "L11" }], issue);
  assert.equal(stages().L11, "FAIL");
  write(path.join(directory, "L11/attempt-1/files.json"), ["changed"], true);
  assert.equal(stages().L11, "INVALID_EVIDENCE");
  const local = { run, machine: "H2", cells: [cells.find((c) => c.group === "RTL")], execute: () => ({ status: 1 }) };
  dispatch(local);
  dispatch({ ...local, resume: true });
  dispatchHistory(run, issue);
  assert.ok(issues.some(([s, r]) => s === "FAIL" && r.includes("review/dispatch")));
});
