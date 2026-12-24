import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { expectedReleaseInputs, listFiles } from "../../scripts/live/candidate.mjs";
import { hash, read, root, sha, write } from "../../scripts/live/io.mjs";

async function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "归档校验-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const project = path.join(temp, "AudioLens");
  const spec = "AudioLens_Live_全功能开发与验收规范.md";
  write(path.join(temp, spec), "临时规范");
  const specHash = sha("临时规范");
  const script = (name) => path.join(project, `scripts/live/${name}.mjs`);
  write(script("matrix"), `export const specHash = '${specHash}';`);
  for (const name of ["archive-development", "candidate", "io"])
    fs.copyFileSync(path.join(root, `scripts/live/${name}.mjs`), script(name));
  const io = await import(pathToFileURL(script("io")).href);
  const run = path.join(io.runs, "test");
  const manifest = { runId: "test", candidateId: null, status: "DEVELOPMENT", specHash };
  for (const name of ["matrix", "requirements", "budget", "cells"]) {
    write(path.join(run, name + ".json"), {});
    manifest[name + "Hash"] = hash(path.join(run, name + ".json"));
  }
  write(path.join(project, "config/live-budget.v1.json"), {});
  write(path.join(project, "tests/live/matrix.v1.json"), {});
  write(path.join(run, "manifest.json"), manifest);
  write(path.join(io.runs, "latest.json"), {
    runId: "test",
    candidateId: null,
    manifestHash: hash(path.join(run, "manifest.json")),
  });
  write(path.join(project, "LICENSE"), "样本");
  write(path.join(project, "THIRD_PARTY_NOTICES.md"), "样本");
  const assembly = "assembly-aBc123";
  const attempt = path.join(run, "review", assembly);
  const dev = path.join(attempt, "development");
  const put = (name, data = "样本") => write(path.join(dev, name), data);
  for (const { id, name, required } of expectedReleaseInputs()) {
    for (const file of required) put(`${id === "W" ? "web-preview" : name}/${file}`);
  }
  for (const file of [
    "windows-local/使用说明.txt",
    "windows-local/THIRD_PARTY_NOTICES.md",
    "README.zh-CN.md",
    "ROLLBACK.md",
    "licenses/Vue.txt",
    "licenses/AudioLens.txt",
    "licenses/ws.txt",
    "licenses/Node.txt",
    "windows-local/licenses/Node.txt",
    "web-preview/assets/NativeConsole-A.js",
    "windows-local/assets/NativeConsole-A.js",
    "licenses/web/GPL-2.0.txt",
    "web-preview/licenses/GPL-2.0.txt",
    "windows-local/licenses/GPL-2.0.txt",
  ])
    put(file);
  const digest = sha("样本");
  const output = `texts/${digest}.txt`;
  put(`licenses/${output}`);
  const licensing = { review: "PENDING", entries: 1, uniqueTexts: 1 };
  put("licenses/inventory.json", {
    review: "PENDING",
    summary: { entries: 1, uniqueTexts: 1 },
    packages: [{ texts: [{ output, sha256: digest, bytes: 6 }] }],
  });
  const sources = io.sourceFiles();
  const sourceHash = sha(JSON.stringify(sources));
  const base = { runId: "test", candidateId: null, status: "UNVERIFIED", sourceHash };
  const files = listFiles(path.join(dev, "web-preview"));
  put("WEB_PREVIEW.json", { schema: "audiolens-live-web-preview.v1", ...base, files });
  const produced = {
    web: sha(JSON.stringify(files, null, 2) + "\n"),
    offlineHelper: digest,
    localServer: digest,
    remote: digest,
  };
  put("build-inputs.json", {
    schema: "audiolens-live-build-inputs.v1",
    ...base,
    artifacts: produced,
    licensing,
    missing: [],
    desktopHash: digest,
    loaderHash: digest,
    launcherHash: digest,
    guardHash: digest,
    engineHash: digest,
    cliHash: digest,
  });
  write(path.join(attempt, "START.json"), { ...base, development: true });
  put("checksums.json", Object.fromEntries(listFiles(dev).map((row) => [row.path, row.sha256])));
  write(path.join(attempt, "result.json"), {
    ...base,
    directory: path.relative(project, dev).replaceAll("\\", "/"),
    missing: [],
    produced,
    checksumsHash: hash(path.join(dev, "checksums.json")),
  });
  const dest = path.join(project, `artifacts/AudioLens-Live-0.2.0-local-${sourceHash.slice(0, 12)}`);
  const execute = (name = assembly) =>
    spawnSync(process.execPath, [script("archive-development"), "--assembly", name], {
      cwd: project,
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: temp },
    });
  return { execute, dest, dev, attempt, project, run, sources, spec };
}

test("隔离归档：独占目录、运行包与源码包分离、中文路径和摘要", async (t) => {
  const { execute, dest, dev, sources, spec } = await fixture(t);
  const result = execute();
  assert.equal(result.status, 0, result.stderr);
  const report = read(path.join(dest, "archive.json"));
  assert.equal(report.official, false);
  assert.equal(report.candidateId, null);
  assert.equal(report.licensing.review, "PENDING");
  assert.equal(report.verifiedEntries, listFiles(dev).length);
  assert.equal(report.source.verifiedEntries, sources.length + 1);
  for (const item of [report, report.source]) {
    const file = path.join(dest, item.file);
    assert.equal(hash(file), item.sha256);
    assert.equal(fs.statSync(file).size, item.bytes);
    const bytes = fs.readFileSync(file);
    assert.ok(bytes.includes(Buffer.from(item === report ? "windows-local/使用说明.txt" : spec)));
    assert.equal(bytes.includes(Buffer.from("AudioLens/scripts/live/io.mjs")), item === report.source);
  }
  assert.match(execute().stderr, /EEXIST/);
  assert.deepEqual(read(path.join(dest, "archive.json")), report);
});

test("拒绝任意路径、失败组装、源码变化、清单篡改及运行身份变化", async (t) => {
  const { execute, dest, dev, attempt, project, run } = await fixture(t);
  const rejected = (pattern, name) => {
    const result = execute(name);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.ok(!fs.existsSync(dest));
  };
  rejected(/assembly-XXXXXX/, "../assembly-aBc123");
  const failed = path.join(attempt, "FAILED.json");
  write(failed, {});
  rejected(/组装失败/);
  fs.unlinkSync(failed);
  write(path.join(project, "LICENSE"), "改变", true);
  rejected(/源码指纹不符/);
  write(path.join(project, "LICENSE"), "样本", true);
  write(path.join(dev, "licenses/Node.txt"), "改变", true);
  rejected(/开发包与校验清单不一致/);
  write(path.join(run, "manifest.json"), {}, true);
  rejected(/运行清单散列不符/);
});
