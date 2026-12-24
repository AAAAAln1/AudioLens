import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { hash, root, sha, write } from "../../scripts/live/io.mjs";
import { compile, expand, specHash } from "../../scripts/live/matrix.mjs";
import { CANDIDATE_SCHEMA, expectedReleaseInputs, freezeCandidate } from "../../scripts/live/candidate.mjs";

// 在系统临时目录隔离整个验证器及源码清单，完全不依赖当前候选或机器登记。
test("isolated package provenance and cross-machine aggregation stay blocked and detect modified build", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "live-bundle-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const base = path.join(temp, "fixture");
  const file = (rel) => path.join(base, rel);
  const spec = "../AudioLens_Live_全功能开发与验收规范.md";
  const matrix = "tests/live/matrix.v1.json",
    budget = "config/live-budget.v1.json";
  for (const rel of ["scripts/live", matrix, budget, spec])
    fs.cpSync(path.join(root, rel), file(rel), { recursive: true });
  for (const rel of [
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "package-lock.json",
    "vite.config.ts",
    "native/engine/src/main.rs",
  ])
    write(file(rel), "fixture");
  const { sourceManifestEntries } = await import(pathToFileURL(file("scripts/live/candidate.mjs")));
  const { inspect } = await import(pathToFileURL(file("scripts/live/verify.mjs")));
  const entries = sourceManifestEntries(),
    sourceHash = sha(JSON.stringify(entries));
  const data = compile(fs.readFileSync(file(spec), "utf8"));
  const cells = expand(data);
  const parent = file("artifacts/run/live/dev");
  const input = (key) => path.join(parent, key + ".json");
  write(input("requirements"), data.requirements);
  write(input("cells"), JSON.stringify(cells));
  fs.copyFileSync(file(matrix), input("matrix"));
  fs.copyFileSync(file(budget), input("budget"));
  const keys = ["matrix", "budget", "requirements", "cells"];
  const manifest = {
    specHash,
    sourceHash,
    createdUtc: "2021-01-01T00:00:00Z",
    counts: { features: 36, outputs: 8, tests: 14, cells: cells.length, K: 360, S: 210 },
    ...Object.fromEntries(keys.map((k) => [k + "Hash", hash(input(k))])),
  };
  write(input("manifest"), { ...manifest, status: "DEVELOPMENT", candidateId: null, runId: "dev" });
  const staging = path.join(temp, "staging");
  const surfaces = expectedReleaseInputs(base).map((s) => ({ ...s, directory: path.join(staging, s.name) }));
  const checksums = {};
  for (const surface of surfaces)
    for (const name of surface.required) {
      const key = `${surface.name}/${name}`;
      write(path.join(staging, key), "fixture");
      checksums[key] = sha("fixture");
    }
  const docs = ["README.zh-CN.md", "ROLLBACK.md", "build-inputs.json"].map((name) => {
    const target = path.join(staging, name);
    write(target, name.endsWith(".json") ? { sourceHash, engineHash: sha("fixture") } : "fixture");
    checksums[name] = hash(target);
    return [name, checksums[name]];
  });
  const { candidateId } = freezeCandidate({
    manifest,
    requirements: input("requirements"),
    budget: input("budget"),
    matrix: input("matrix"),
    surfaces,
    sourceEntries: [...entries, ...docs],
  });
  const release = file("release/live/" + candidateId);
  fs.mkdirSync(path.dirname(release), { recursive: true });
  fs.renameSync(staging, release);
  const identity = { candidateId, sourceHash, parentRunId: "dev", status: "UNVERIFIED" };
  write(path.join(release, "candidate.json"), { ...identity, schema: CANDIDATE_SCHEMA, runId: "h2" });
  const checks = path.join(release, "checksums.json");
  write(checks, checksums);
  const evidence = path.join(temp, "bundle");
  for (const id of ["h1", "h2"]) {
    const dir = path.join(evidence, id);
    write(path.join(dir, "files.json"), entries);
    for (const key of keys) fs.copyFileSync(input(key), path.join(dir, key + ".json"));
    write(path.join(dir, "manifest.json"), {
      ...manifest,
      ...identity,
      runId: id,
      checksumsHash: hash(checks),
      machine: { machine: id.toUpperCase(), fingerprint: sha(id), status: "BLOCKED" },
    });
  }
  const args = { candidate: candidateId, evidence, recompute: true };
  const result = inspect("verify", args);
  assert.equal(result.exitCode, 2, JSON.stringify(result));
  assert.deepEqual(result.runIds.sort(), ["h1", "h2"]);
  assert.equal(result.planned, cells.length);
  assert.equal(result.reported, 0);
  for (const needle of ["T03", "L12 待独立复核", "缺格", "H1", "H2"])
    assert.ok(
      result.issues.some((i) => i.reason.includes(needle)),
      needle,
    );
  assert.deepEqual(fs.readdirSync(evidence).sort(), ["h1", "h2"]);
  const loop = cells.find((c) => c.machine === "H2" && c.group === "X" && c.input === "loop");
  const expectedFrames = loop.rate * loop.seconds;
  const raw = path.join(evidence, "h2", "raw", loop.cellId, "T12.json");
  write(raw, {
    ...manifest,
    candidateId,
    runId: "h2",
    fingerprint: sha("h2"),
    cellId: loop.cellId,
    profile: loop.graph,
    round: loop.round,
    client: loop.client,
    mode: "physical",
    sampleRateHz: loop.rate,
    startMonotonicNs: 0,
    endMonotonicNs: loop.seconds * 1e9,
    requiredDurationSeconds: loop.seconds,
    expectedFrames,
    frameRanges: [{ startFrame: 0, endFrame: expectedFrames - 1 }],
  });
  const failure = inspect("verify", args);
  assert.equal(failure.exitCode, 1, JSON.stringify(failure));
  assert.ok(failure.issues.some((i) => i.status === "FAIL" && i.reason.includes(loop.cellId)));
  write(path.join(evidence, "h2", "derived", "unknown.json"), { status: "PASS" });
  const invalid = inspect("verify", args);
  assert.equal(invalid.exitCode, 3);
  assert.deepEqual(new Set(invalid.issues.map((i) => i.status)), new Set(["FAIL", "BLOCKED", "INVALID_EVIDENCE"]));
  write(path.join(release, "web/index.html"), "changed", true);
  const changed = inspect("verify", args);
  assert.equal(changed.exitCode, 3);
  assert.match(changed.error, /重算候选 ID/);
});
