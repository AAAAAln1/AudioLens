import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { hash, read, root, sha, write } from "../../scripts/live/io.mjs";
import { compile, expand, specHash } from "../../scripts/live/matrix.mjs";
import { stageHistory } from "../../scripts/live/verify-history.mjs";

// CLI 的 runs 由模块位置决定，复制脚本使所有读写都落在临时运行中。
function fixture(t, full = false) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "stage-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const base = path.join(temp, "fixture");
  const scripts = path.join(base, "scripts/live");
  fs.cpSync(path.join(root, "scripts/live"), scripts, { recursive: true });
  const directory = path.join(base, "artifacts/run/live/dev");
  const file = (name) => path.join(directory, name);
  const manifest = {
    runId: "dev",
    candidateId: null,
    specHash,
    status: "DEVELOPMENT",
    createdUtc: new Date().toISOString(),
    sourceHash: sha("[]"),
  };
  if (full) {
    const spec = "../AudioLens_Live_全功能开发与验收规范.md";
    for (const rel of [spec, "tests/live/matrix.v1.json", "config/live-budget.v1.json"])
      fs.cpSync(path.join(root, rel), path.join(base, rel));
    const data = compile(fs.readFileSync(path.join(base, spec), "utf8"));
    const cells = expand(data);
    manifest.counts = { features: 36, outputs: 8, tests: 14, cells: cells.length, K: 360, S: 210 };
    write(file("requirements.json"), data.requirements);
    write(file("cells.json"), JSON.stringify(cells));
    fs.copyFileSync(path.join(base, "tests/live/matrix.v1.json"), file("matrix.json"));
    fs.copyFileSync(path.join(base, "config/live-budget.v1.json"), file("budget.json"));
  } else {
    write(file("requirements.json"), { stages: [{ id: "L01", requires: [] }], features: [], outputs: [] });
    for (const key of ["cells", "budget", "matrix"]) write(file(key + ".json"), []);
  }
  for (const key of ["requirements", "matrix", "budget", "cells"]) manifest[key + "Hash"] = hash(file(key + ".json"));
  write(file("manifest.json"), manifest);
  write(file("../latest.json"), { runId: "dev", candidateId: null, manifestHash: hash(file("manifest.json")) });
  function cli(success, op, ...args) {
    const child = spawnSync(process.execPath, [path.join(scripts, "stage.mjs"), op, "L01", ...args], {
      cwd: base,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(child.status, success ? 0 : 1, child.stderr || child.stdout);
    return success ? JSON.parse(child.stdout) : child.stderr;
  }
  function inspect() {
    const details = {},
      issues = [];
    const states = stageHistory(
      { directory, manifest },
      [{ id: "L01" }],
      (status, reason) => issues.push({ status, reason }),
      details,
    );
    return { state: states.L01, ...details.L01, issues };
  }
  return { file, scripts, inspect, run: cli.bind(null, true), reject: cli.bind(null, false) };
}

test("status --latest 独立显示当前尝试、被替代的未结束尝试和历史失败", async (t) => {
  const { file, run, scripts, inspect } = fixture(t, true);
  const { inspect: verify } = await import(pathToFileURL(path.join(scripts, "verify.mjs")));
  assert.equal(inspect().current.status, "PENDING");
  run("start");
  run("finish", "FAIL", "old failure", "retry");
  run("start");
  run("start");
  const status = () => verify("status", { latest: true });
  const result = status();
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.stages.L01, "FAIL");
  const { current, history } = result.stageDetails.L01;
  assert.equal(current.attempt, "attempt-3");
  assert.equal(current.status, "RUNNING");
  assert.deepEqual(
    history.map((r) => r.status),
    ["FAIL", "INTERRUPTED", "RUNNING"],
  );
  assert.equal(history[0].next, "retry");
  assert.ok(result.issues.some((i) => i.status === "FAIL"));
  run("finish", "INTERRUPTED", "stopped", "rerun");
  assert.equal(inspect().current.status, "INTERRUPTED");
  write(file("L01/attempt-1/files.json"), [], true);
  const bad = status();
  assert.equal(bad.exitCode, 3);
  assert.equal(bad.stages.L01, "INVALID_EVIDENCE");
  assert.equal(bad.stageDetails.L01.current.status, "INTERRUPTED");
});

test("多目录一次绑定，结束前后均复验大文件和历史清单", (t) => {
  const { file, run, reject, inspect } = fixture(t);
  const audio = file("review/a/nested/audio.bin");
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 19, 42);
  fs.mkdirSync(path.dirname(audio), { recursive: true });
  fs.writeFileSync(audio, bytes);
  write(file("native-builds/b/build.log"), "ok");
  const prefix = "L01/attempt-1/";
  const links = file(prefix + "LINKS.json");
  reject("link", "review/a");
  run("start");
  assert.equal(run("link", "review/a", "native-builds\\b").linkedFiles, 2);
  const entries = read(links).evidence;
  assert.deepEqual(entries, [
    { path: "native-builds/b/build.log", bytes: 2, sha256: sha("ok") },
    { path: "review/a/nested/audio.bin", bytes: bytes.length, sha256: sha(bytes) },
  ]);
  reject("link", "review/a");
  fs.writeFileSync(audio, Buffer.alloc(bytes.length));
  assert.equal(inspect().state, "INVALID_EVIDENCE");
  reject("finish", "BLOCKED", "reason", "retry");
  assert.ok(!fs.existsSync(file(prefix + "BLOCKED_REPORT.md")));
  fs.writeFileSync(audio, bytes);
  run("finish", "BLOCKED", "reason", "retry");
  reject("link", "review/a");
  const failed = file(prefix + "FAILED.json");
  const end = read(failed);
  assert.deepEqual(end.evidence.slice(-2), entries);
  assert.ok(end.evidence.some((e) => e.path === prefix + "LINKS.json" && e.sha256 === hash(links)));
  assert.equal(inspect().state, "BLOCKED");
  write(failed, { ...end, evidence: end.evidence.slice(0, -1) }, true);
  assert.equal(inspect().state, "INVALID_EVIDENCE");
  write(file("review/other/file"), "extra");
  const extra = { path: "review/other/file", bytes: 5, sha256: sha("extra") };
  write(failed, { ...end, evidence: [...end.evidence, extra] }, true);
  assert.equal(inspect().state, "INVALID_EVIDENCE");
  write(failed, end, true);
  run("start");
  fs.writeFileSync(audio, Buffer.alloc(bytes.length));
  const changed = inspect();
  assert.equal(changed.current.status, "RUNNING");
  assert.equal(changed.state, "INVALID_EVIDENCE");
  fs.writeFileSync(audio, bytes);
  write(file("review/a/extra"), "new");
  assert.equal(inspect().state, "INVALID_EVIDENCE");
  fs.unlinkSync(file("review/a/extra"));
  fs.unlinkSync(audio);
  assert.equal(inspect().state, "INVALID_EVIDENCE");
  reject("finish", "FAIL", "reason", "retry");
  fs.writeFileSync(audio, bytes);
  write(links, { ...read(links), prefix: "L01/attempt-2/" }, true);
  assert.equal(inspect().state, "INVALID_EVIDENCE");
});

test("拒绝空目录、重复、越界和目录链接，失败不产生部分清单", (t) => {
  const { file, run, reject } = fixture(t);
  run("start");
  write(file("review/a/b/file"), "x");
  fs.mkdirSync(file("review/empty"));
  fs.symlinkSync(file("review/a"), file("review/alias"), "junction");
  for (const args of [
    [],
    ["review"],
    ["review/empty"],
    ["review/a/b/file"],
    ["review/a", "review/a"],
    ["review/a", "review/a/b"],
    ["review/a", "../dev"],
    ["review/../L01"],
    ["L01/attempt-1"],
    [file("review/a")],
    ["review/alias/b"],
  ]) {
    reject("link", ...args);
    assert.ok(!fs.existsSync(file("L01/attempt-1/LINKS.json")));
  }
  fs.symlinkSync(file("review/empty"), file("review/a/nested"), "junction");
  reject("link", "review/a");
});

test("并发命令没有退出码时禁止封存和启动下一轮，旧版中断输出仍可显式记录", (t) => {
  const { file, run, reject, inspect } = fixture(t);
  run("start");
  const base = "L01/attempt-1/commands/job/";
  write(file(base + "output.log"), "working");
  write(file(base + "started.json"), { pid: process.pid, command: ["node", "--version"] });
  for (const status of ["BLOCKED", "FAIL", "INTERRUPTED"])
    assert.match(reject("finish", status, "reason", "retry"), /尚无退出回执/);
  assert.match(reject("start"), /尚无退出回执/);
  assert.ok(!fs.existsSync(file("L01/attempt-1/BLOCKED_REPORT.md")));
  assert.equal(inspect().current.status, "RUNNING");
  fs.unlinkSync(file(base + "started.json"));
  assert.match(reject("finish", "FAIL", "reason", "retry"), /尚无退出回执/);
  run("finish", "INTERRUPTED", "reason", "retry");
  assert.equal(inspect().current.status, "INTERRUPTED");
  run("start");
  assert.equal(inspect().current.attempt, "attempt-2");
});

test("保留旧尝试失败，当前 BLOCKED 可见，终态冲突和编号缺口拒绝恢复", (t) => {
  const { run, reject, inspect, file } = fixture(t);
  run("start");
  run("finish", "FAIL", "first", "retry");
  run("start");
  run("finish", "BLOCKED", "missing", "next command");
  const result = inspect();
  assert.equal(result.state, "FAIL");
  assert.equal(result.current.status, "BLOCKED");
  assert.equal(result.current.next, "next command");
  const conflict = file("L01/attempt-1/END.json");
  write(conflict, {});
  assert.equal(inspect().state, "INVALID_EVIDENCE");
  reject("start");
  fs.unlinkSync(conflict);
  fs.renameSync(file("L01/attempt-2"), file("L01/attempt-3"));
  assert.throws(inspect, /编号/);
  reject("start");
});
