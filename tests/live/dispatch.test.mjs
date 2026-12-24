import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { commandFor, dispatch, exitCode, machineBlock, plan, verifyCandidate } from "../../scripts/live/dispatch.mjs";
import { CANDIDATE_SCHEMA, expectedReleaseInputs, freezeCandidate } from "../../scripts/live/candidate.mjs";
import { hash, read, root, sha, write } from "../../scripts/live/io.mjs";
import { expand } from "../../scripts/live/matrix.mjs";

const machine = "H2";
const matrix = read(path.join(root, "tests/live/matrix.v1.json"));
const requirements = {
  features: Array.from({ length: 36 }, (_, i) => ({
    id: `F${i + 1}`,
    subcases: [{ id: "action" }],
    surfaces: ["W"],
    stage: "L01",
    testIds: ["T02"],
  })),
  outputs: Array.from({ length: 8 }, (_, i) => ({
    id: `OUT0${i + 1}`,
    branches: ["branch"],
    surfaces: ["N"],
    testIds: ["T02"],
    parentIds: ["F1"],
  })),
  tests: Array.from({ length: 14 }, (_, i) => `T${i + 1}`),
};
const cells = expand({ matrix, requirements });
const bench = cells.filter((c) => c.group === "S" && c.machine === machine);
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-dispatch-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manifest = {
    runId: "run",
    candidateId: sha("candidate"),
    specHash: matrix.specHash,
    matrixHash: sha("matrix"),
    budgetHash: sha("budget"),
    counts: { cells: cells.length },
    createdUtc: "2026-01-01T00:00:00Z",
  };
  return { directory, manifest, runId: manifest.runId };
}
function invoke(run, subset, execute, extra = {}) {
  const result = dispatch({ run, machine, cells: subset, execute, resume: true, ...extra });
  return read(path.join(run.directory, result.index));
}

test("真实矩阵轴按机型分配且不将功能追溯、压力或 OUT08 误调为测量", (t) => {
  const run = fixture(t);
  for (const [key, value] of Object.entries({ matrix, requirements, cells }))
    write(path.join(run.directory, key + ".json"), value);
  const h2 = plan(run, machine),
    h1 = plan(run, "H1");
  assert.equal(h2.length + h1.length, cells.length);
  assert.equal(h2.filter((c) => c.group === "K").length, 360);
  assert.equal(h1.length, 102);
  const modes = { bench: 0, soak: 0, hardware: 0 };
  for (const cell of h2) {
    const command = commandFor(cell, machine);
    if (!command) continue;
    const mode = { S: "bench", X: "soak", RTL: "hardware" }[cell.group];
    if (mode === "soak") assert.equal(cell.input, "loop");
    assert.deepEqual(command, [
      process.execPath,
      "scripts/live/measure.mjs",
      mode,
      "--machine",
      machine,
      "--cell",
      cell.cellId,
    ]);
    modes[mode]++;
  }
  assert.deepEqual(modes, { bench: 114, soak: 4, hardware: 60 });
  assert.equal(commandFor(h1[0], machine), null);
  write(path.join(run.directory, "cells.json"), cells.slice(1), true);
  assert.throws(() => plan(run, machine), /冻结格/);
});

test("按正式打包算法校验发行输入、源码及候选散列", (t) => {
  const run = fixture(t),
    base = run.directory;
  const file = (name) => path.join(base, name);
  const sources = [["app", sha("app")]];
  const { manifest } = run;
  manifest.sourceHash = sha(JSON.stringify(sources));
  write(file("files.json"), sources);
  const inputs = {};
  for (const name of ["requirements", "matrix", "budget"]) {
    inputs[name] = file(name + ".json");
    write(inputs[name], {});
  }
  const surfaces = expectedReleaseInputs(base).map((s) => ({ ...s, directory: file(s.name) }));
  const checksums = {};
  for (const surface of surfaces)
    for (const name of surface.required) {
      const key = `${surface.name}/${name}`;
      write(file(key), key);
      checksums[key] = hash(file(key));
    }
  const docs = ["README.zh-CN.md", "ROLLBACK.md", "build-inputs.json"].map((name) => [name, sha(name)]);
  const { candidateId } = freezeCandidate({ ...inputs, manifest, surfaces, sourceEntries: [...sources, ...docs] });
  manifest.candidateId = candidateId;
  const dest = (name) => file(`release/live/${candidateId}/${name}`);
  for (const [name, digest] of docs) {
    write(dest(name), name);
    checksums[name] = digest;
  }
  for (const surface of surfaces) fs.renameSync(surface.directory, dest(surface.name));
  write(dest("candidate.json"), { ...manifest, schema: CANDIDATE_SCHEMA });
  write(dest("checksums.json"), checksums);
  manifest.checksumsHash = hash(dest("checksums.json"));
  verifyCandidate(run, base, () => sources);
  assert.throws(() => verifyCandidate(run, base, () => []), /源码/);
  write(dest("web/index.html"), "changed", true);
  assert.throws(() => verifyCandidate(run, base, () => sources), /候选 ID/);
});

test("硬件指纹、工具和就绪状态必须同时匹配", () => {
  const frozen = {
    machine,
    status: "READY",
    missing: [],
    fingerprint: sha("device"),
    tools: { node: process.version },
  };
  assert.equal(machineBlock(frozen, frozen, machine), null);
  for (const override of [
    { machine: "H1" },
    { fingerprint: sha("other") },
    { missing: ["A2"] },
    { tools: {} },
    { status: "BLOCKED" },
  ])
    assert.ok(machineBlock(frozen, { ...frozen, ...override }, machine));
});

test("开发检查分开归档，按源码复用，不抵扣任何正式格", (t) => {
  const run = fixture(t);
  run.manifest.candidateId = null;
  const called = [];
  const once = () =>
    invoke(
      run,
      [cells[0], ...bench.slice(0, 2)],
      (cmd) => {
        called.push(cmd);
        return { status: 0, stdout: "ok" };
      },
      { developmentKey: "v1" },
    );
  const first = once();
  assert.equal(first.status, "BLOCKED");
  assert.deepEqual(Object.keys(first.local), ["unit", "contract", "judges"]);
  assert.ok(Object.values(first.entries).every((entry) => entry.status === "BLOCKED"));
  assert.equal(once().launched, 0);
  assert.equal(called.length, 3);
  assert.ok(called.every((cmd) => !cmd.includes("scripts/live/measure.mjs")));
});

test("失败不重跑，阻塞和中断重试，退出零与 stdout 无法证明完成", (t) => {
  const run = fixture(t),
    subset = bench.slice(0, 4);
  const stage = path.join(run.directory, "resume.json");
  write(stage, "stage");
  const results = [{ status: 1 }, { status: 2 }, { signal: "SIGTERM" }, { status: 0, stdout: "PASS" }];
  const first = invoke(run, subset, () => results.shift());
  assert.equal(first.exitCode, 1);
  assert.deepEqual(
    Object.values(first.entries).map((x) => x.status),
    ["FAIL", "BLOCKED", "INTERRUPTED", "BLOCKED"],
  );
  const called = [];
  const second = invoke(run, subset, (cmd) => {
    called.push(cmd.at(-1));
    return { status: 2 };
  });
  assert.deepEqual(
    called,
    subset.slice(1).map((c) => c.cellId),
  );
  assert.equal(second.exitCode, 1);
  assert.equal(second.attempt, "attempt-2");
  assert.equal(fs.readFileSync(stage, "utf8"), "stage");
  const folder = path.join(run.directory, "review/dispatch/H2/attempt-1");
  write(
    path.join(
      folder,
      fs.readdirSync(folder).find((n) => n.includes("-stop-")),
    ),
    {},
    true,
  );
  assert.throws(() => invoke(run, subset, () => ({ status: 0 })), /散列/);
  assert.equal(exitCode(["FAIL", "INVALID_EVIDENCE", "BLOCKED"]), 3);
});

test("只有启动记录时按中断重试，已结算的失败日志丢失时停止", (t) => {
  const run = fixture(t);
  const subset = bench.slice(0, 1);
  invoke(run, subset, () => ({ status: 2 }));
  const base = path.join(run.directory, "review/dispatch/H2");
  const folder = path.join(base, "attempt-1");
  for (const name of fs.readdirSync(folder)) if (!name.includes("-start-")) fs.unlinkSync(path.join(folder, name));
  const second = invoke(run, subset, () => ({ status: 1 }));
  assert.equal(second.launched, 1);
  const stop = path.join(
    base,
    second.attempt,
    second.logs.find((name) => name.includes("-stop-")),
  );
  assert.equal(read(stop).previous.status, "INTERRUPTED");
  fs.unlinkSync(stop);
  assert.throws(() => invoke(run, subset, () => ({ status: 0 })), /日志缺失/);
});

test("机器阻塞和未接入格不触发命令", (t) => {
  const run = fixture(t);
  const blocked = invoke(run, bench.slice(0, 2), () => ({ status: 1 }), { block: "缺 A2" });
  assert.equal(blocked.launched, 0);
  const missing = invoke(run, [cells[0], cells.find((c) => c.input === "cpu50")], () => ({ status: 1 }));
  assert.equal(missing.launched, 0);
  assert.match(missing.entries[cells[0].cellId].reason, /adapter/);
});

test("不重复采集已有原始文件，恢复时重新验散列，拒绝跨格及路径跳转", (t) => {
  const run = fixture(t),
    cell = bench[0];
  const raw = `raw/${cell.cellId}/a.bin`;
  const file = path.join(run.directory, raw);
  write(file, "data");
  const report = {
    ...run.manifest,
    cellId: cell.cellId,
    requirementIds: cell.requirementIds,
    command: commandFor(cell, machine),
    status: "PASS",
    exitCode: 0,
    startedUtc: "2026-01-02T00:00:00Z",
    endedUtc: "2026-01-02T00:11:00Z",
    elapsedMonotonicMs: 660000,
    sampleCount: 1000,
    expectedFrames: cell.rate * 660,
    actualFrames: cell.rate * 660,
    metrics: [{ name: "callback" }],
    rawFiles: [{ path: raw, bytes: 4, sha256: hash(file), tool: "recorder", source: "physical" }],
  };
  const first = invoke(run, [cell], () => {
    write(path.join(run.directory, `derived/${cell.cellId}.json`), report);
    return { status: 0 };
  });
  assert.equal(first.status, "BLOCKED");
  assert.ok(first.entries[cell.cellId].reportHash);
  assert.equal(invoke(run, [cell], () => ({ status: 1 })).launched, 0);
  write(file, "edit", true);
  assert.equal(invoke(run, [cell], () => ({ status: 0 })).exitCode, 3);
  for (const other of bench.slice(1, 3)) {
    const altered = { ...report, command: commandFor(other, machine), cellId: other.cellId };
    if (other === bench[2]) altered.rawFiles = [{ ...report.rawFiles[0], path: `raw/${other.cellId}/../a.bin` }];
    write(path.join(run.directory, `derived/${other.cellId}.json`), altered);
    assert.equal(invoke(run, [other], () => ({ status: 0 })).exitCode, 3);
  }
});
