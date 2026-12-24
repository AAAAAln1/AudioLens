import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hash, root, sha, write } from "../../scripts/live/io.mjs";
import { compile, specHash } from "../../scripts/live/matrix.mjs";
import { checkScenarioPlan, inspectScenarios, scenarioFile, scenarios } from "../../scripts/live/scenarios.mjs";

const source = fs.readFileSync(path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md"));
const { requirements } = compile(source.toString("utf8"));
const plan = scenarios(requirements);

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-scenarios-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, scenarioFile);
  write(file, plan);
  const manifest = { runId: "test", candidateId: sha("test"), scenariosHash: hash(file) };
  const run = { directory, manifest };
  function inspect(records, overrides = {}) {
    if (records)
      write(path.join(directory, plan.evidenceIndex), { ...manifest, version: "1.2", records, ...overrides }, true);
    const issues = [];
    const summary = inspectScenarios([run], plan, (status, reason) => issues.push({ status, reason }));
    return { ...summary, issues };
  }
  function report({ caseId, application }) {
    const evidence = {};
    for (const channel of plan.channels) {
      const name = `raw/${caseId}/${channel}`;
      write(path.join(directory, name), name);
      evidence[channel] = { path: name, sha256: sha(name) };
    }
    return {
      caseId,
      actualApp: application,
      version: "test",
      headphones: "fixture",
      actions: "test",
      impression: "test",
      status: "PASS",
      processed: true,
      restored: true,
      authorized: true,
      environment: "isolated",
      evidence,
    };
  }
  return { run, file, inspect, report };
}

test("1.2 expands four applications and two speech cases independently of 1.1", () => {
  assert.equal(sha(source), specHash);
  assert.equal(plan.baseSpecHash, specHash);
  assert.deepEqual(requirements, compile(source.toString("utf8")).requirements);
  for (let n = 1; n <= 8; n++) {
    const rows = plan.cases.filter((c) => c.id === `听0${n}`);
    assert.deepEqual(
      rows.map((r) => r.application),
      ["QQ 音乐", "浏览器播放", "游戏", "会议应用"],
    );
  }
  assert.deepEqual(
    plan.cases.slice(32).map((c) => c.caseId),
    ["说01", "说02"],
  );
  assert.deepEqual(plan.cases[8].references, ["F11", "F12", "F13", "F14", "F15", "OUT01", "OUT02", "T03", "T04"]);
  assert.match(plan.rules.join(""), /95%.*50 毫秒.*99%.*80 毫秒.*12 分贝.*1 分贝.*0.5 分贝/);
});

test("legacy runs are readable but cannot supply scenario credit; rewritten hashes cannot hide omissions", (t) => {
  const { run, file, inspect } = fixture(t);
  assert.equal(checkScenarioPlan(run, plan), true);
  const legacy = { directory: path.join(run.directory, "old"), manifest: {} };
  assert.equal(checkScenarioPlan(legacy, plan), false);
  assert.throws(() => checkScenarioPlan({ ...legacy, manifest: run.manifest }, plan), /缺失/);
  assert.equal(inspect().missing.length, 34);
  write(file, { ...plan, cases: plan.cases.slice(1) }, true);
  assert.throws(() => checkScenarioPlan(run, plan), /散列/);
  run.manifest.scenariosHash = hash(file);
  assert.throws(() => checkScenarioPlan(run, plan), /追溯/);
});

test("four independent files, field evidence, authorization and run identity are mandatory", (t) => {
  const { inspect, report } = fixture(t);
  const records = plan.cases.map(report);
  const result = inspect(records);
  assert.equal(result.reported, 34);
  assert.deepEqual(
    result.issues.map((i) => i.status),
    ["BLOCKED"],
  );
  const invalid = (...args) => assert.equal(inspect(...args).issues[0].status, "INVALID_EVIDENCE");
  const row = records[0];
  for (const key of plan.channels) invalid([{ ...row, evidence: { ...row.evidence, [key]: undefined } }]);
  for (const key of ["actualApp", "headphones", "restored", "processed", "actions", "impression", "version"]) {
    invalid([{ ...row, [key]: undefined }]);
  }
  invalid([row, row]);
  invalid([row], { candidateId: sha("old") });
  invalid([row], { scenariosHash: specHash });
  invalid([{ ...records[32], authorized: false }]);
  invalid([{ ...records[33], environment: "public" }]);
  for (const proof of [
    row.evidence.operations,
    { path: "raw/../secret", sha256: sha("x") },
    { ...row.evidence.listening, sha256: sha("wrong") },
  ]) {
    invalid([{ ...row, evidence: { ...row.evidence, listening: proof } }]);
  }
});

test("explicit failure and equipment blockers retain their reasons alongside missing cases", (t) => {
  const { inspect } = fixture(t);
  const { issues, missing } = inspect([
    { caseId: "听01-qqmusic", status: "FAIL", reason: "同意后重复播放" },
    { caseId: "说01", status: "BLOCKED", reason: "未授权" },
  ]);
  assert.equal(missing.length, 32);
  assert.deepEqual(issues.slice(0, 2), [
    { status: "FAIL", reason: "听01-qqmusic 同意后重复播放" },
    { status: "BLOCKED", reason: "说01 未授权" },
  ]);
});
