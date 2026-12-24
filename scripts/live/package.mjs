import fs from "node:fs";
import { scenarioFile } from "./scenarios.mjs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  findLatestRun,
  createPreview,
  expectedReleaseInputs,
  freezeCandidate,
  missingSurfaceInputs,
  runReleaseBuild,
  sourceManifestEntries,
} from "./candidate.mjs";
import { hash, now, print, read, root, runs, safe, sha, write } from "./io.mjs";
import { randomBytes } from "node:crypto";

const { values: args } = parseArgs({
  options: {
    release: { type: "boolean" },
    preview: { type: "boolean" },
    dist: { type: "string" },
    out: { type: "string" },
  },
});

function fail(message, details = []) {
  process.stderr.write(`${message}\n${details.map((item) => `- ${item}`).join("\n")}\n`);
  process.exitCode = 2;
}

function preview() {
  if (!args.dist) throw new Error("--preview 必须同时指定 --dist <目录>");
  const run = findLatestRun();
  const output = args.out ?? path.join(run.directory, "review", `preview-${Date.now()}`);
  const result = createPreview({ dist: args.dist, outputDirectory: output, runId: run.runId });
  print({
    status: result.status,
    outputDirectory: result.outputDirectory,
    webPreview: path.join(result.outputDirectory, "WEB_PREVIEW.json"),
  });
}

function release() {
  const run = findLatestRun();
  const { manifest } = run;
  if (manifest.candidateId) throw new Error("当前运行已冻结候选，禁止覆盖旧候选");
  const attempt = fs.mkdtempSync(path.join(run.directory, "review/package-"));
  const inputs = expectedReleaseInputs().slice(1);
  const missing = missingSurfaceInputs(inputs).map((s) => `${s.name} 缺少 ${s.required.join("、")}`);
  const documents = ["README.zh-CN.md", "ROLLBACK.md", "build-inputs.json"];
  const file = (name) => safe(root, `release-inputs/${name}`);
  for (const name of documents) if (!fs.existsSync(file(name)) || !fs.statSync(file(name)).size) missing.push(name);
  const stages = read(path.join(run.directory, "requirements.json")).stages;
  for (const { id } of stages.slice(0, 11)) {
    const folder = safe(run.directory, id);
    const latest = fs.existsSync(folder)
      ? fs
          .readdirSync(folder)
          .filter((x) => /^attempt-\d+$/.test(x))
          .sort((a, b) => Number(b.slice(8)) - Number(a.slice(8)))[0]
      : null;
    const end = latest && safe(folder, latest + "/END.json");
    if (
      !end ||
      !fs.existsSync(end) ||
      read(end).status !== "PASS" ||
      fs.existsSync(safe(folder, latest + "/FAILED.json"))
    )
      missing.push(id + " 未通过");
  }
  if (missing.length) {
    write(path.join(attempt, "package-blocked.json"), {
      status: "BLOCKED",
      runId: run.runId,
      checkedUtc: now(),
      missing,
    });
    fail("发行候选未生成", missing);
    return;
  }
  const sourceEntries = sourceManifestEntries();
  const sourceHash = sha(JSON.stringify(sourceEntries));
  const provenance = read(file("build-inputs.json"));
  if (
    provenance.sourceHash !== sourceHash ||
    provenance.engineHash !== hash(file("windows-local/audiolens-engine.exe")) ||
    provenance.engineHash !== hash(path.join(root, "native/target/release/audiolens-engine.exe"))
  )
    throw Error("原生发行输入版本不匹配");
  const receipt = path.join(attempt, "build.json");
  const build = runReleaseBuild(receipt);
  write(path.join(attempt, "build-result.json"), build);
  if (
    build.exitCode !== 0 ||
    read(receipt).sourceHash !== sourceHash ||
    sha(JSON.stringify(sourceManifestEntries())) !== sourceHash
  )
    throw Error("生产构建失败或源码已变化");
  const surfaces = expectedReleaseInputs(root, path.join(build.dest, "AudioLens/dist-product"));
  if (missingSurfaceInputs(surfaces).length) throw Error("发行输入不完整");
  const base = path.join(root, "release/live");
  fs.mkdirSync(base, { recursive: true });
  const releaseDirectory = fs.mkdtempSync(path.join(base, "pending-"));
  for (const surface of surfaces) {
    const target = path.join(releaseDirectory, surface.name);
    fs.cpSync(surface.directory, target, { recursive: true, force: false, errorOnExist: true });
    surface.directory = target;
  }
  for (const doc of documents) fs.copyFileSync(file(doc), path.join(releaseDirectory, doc), fs.constants.COPYFILE_EXCL);
  const frozen = freezeCandidate({
    manifest: { ...manifest, sourceHash },
    requirements: path.join(run.directory, "requirements.json"),
    matrix: path.join(run.directory, "matrix.json"),
    budget: path.join(run.directory, "budget.json"),
    sourceEntries: [...sourceEntries, ...documents.map((name) => [name, hash(path.join(releaseDirectory, name))])],
    surfaces,
  });
  const destination = path.join(base, frozen.candidateId);
  if (fs.existsSync(destination)) throw new Error(`候选目录已存在，拒绝覆盖 ${frozen.candidateId}`);
  const names = Object.fromEntries(surfaces.map((s) => [s.id, s.name]));
  const checksums = Object.fromEntries(
    frozen.files.map((file) => [`${names[file.surface]}/${file.path}`, file.sha256]),
  );
  for (const doc of documents) checksums[doc] = hash(path.join(releaseDirectory, doc));
  write(path.join(releaseDirectory, "checksums.json"), checksums);
  const runId = now().replace(/[-:.]/g, "") + "-" + sourceHash.slice(0, 12) + "-" + randomBytes(4).toString("hex");
  write(path.join(releaseDirectory, "candidate.json"), {
    schema: "audiolens-live-candidate.v1",
    candidateId: frozen.candidateId,
    status: frozen.status,
    runId,
    sourceHash,
    parentRunId: run.runId,
    surfaces: SURFACE_SUMMARY(frozen.files),
  });
  const dir = safe(runs, runId);
  for (const key of ["review", "coverage", "raw", "derived"]) fs.mkdirSync(path.join(dir, key), { recursive: true });
  for (const key of ["requirements", "cells", "budget", "matrix"])
    fs.copyFileSync(safe(run.directory, key + ".json"), safe(dir, key + ".json"), fs.constants.COPYFILE_EXCL);
  if (manifest.scenariosHash)
    fs.copyFileSync(safe(run.directory, scenarioFile), safe(dir, scenarioFile), fs.constants.COPYFILE_EXCL);
  write(path.join(dir, "files.json"), sourceEntries);
  const manifestPath = path.join(dir, "manifest.json");
  write(manifestPath, {
    ...manifest,
    runId,
    sourceHash,
    candidateId: frozen.candidateId,
    parentRunId: run.runId,
    status: "UNVERIFIED",
    createdUtc: now(),
    checksumsHash: hash(path.join(releaseDirectory, "checksums.json")),
  });
  fs.renameSync(releaseDirectory, destination);
  const pointer = { runId, candidateId: frozen.candidateId, manifestHash: hash(manifestPath) };
  for (const name of ["latest-candidate.json", "latest.json"]) {
    const temp = path.join(runs, `${name}.${runId}.tmp`);
    write(temp, pointer);
    fs.renameSync(temp, path.join(runs, name));
  }
  print({ status: frozen.status, candidateId: frozen.candidateId, directory: destination });
}

function SURFACE_SUMMARY(files) {
  return Object.fromEntries(
    ["W", "N", "D", "C", "R"].map((id) => [id, { files: files.filter((file) => file.surface === id).length }]),
  );
}

try {
  if (process.version !== "v22.19.0" || !!args.preview === !!args.release || (args.release && (args.out || args.dist)))
    throw Error("使用 Node 22.19.0 并选择唯一打包模式");
  if (args.preview) preview();
  else if (args.release) release();
  else throw new Error("请指定 --release 或 --preview --dist <目录>");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
