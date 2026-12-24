import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { hash, now, read, safe, sha, write, root, runs, sourceFiles } from "./io.mjs";
import { specHash } from "./matrix.mjs";

export const SURFACES = ["W", "N", "D", "C", "R"];
export const CANDIDATE_SCHEMA = "audiolens-live-candidate.v1";

export function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  if (fs.lstatSync(directory).isSymbolicLink()) throw Error("候选输入不能为链接");
  const result = [];
  function visit(current, relative = "") {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`候选发行物含符号链接 ${rel}`);
      if (/^(?:\.env(?:\..*)?|.*\.(?:pfx|pem|key|log)|session\.json|take-.*)$/i.test(entry.name))
        throw Error(`禁止打包运行数据 ${rel}`);
      if (entry.isDirectory()) visit(full, rel);
      else if (entry.isFile())
        result.push({ path: rel.replaceAll("\\", "/"), sha256: hash(full), bytes: fs.statSync(full).size });
    }
  }
  visit(directory);
  return result;
}

export function freezeCandidate({ manifest, requirements, matrix, budget, sourceEntries, surfaces }) {
  const files = surfaces.flatMap((surface) =>
    listFiles(surface.directory).map((entry) => ({ surface: surface.id, ...entry })),
  );
  const candidateId = sha(
    JSON.stringify({
      schema: CANDIDATE_SCHEMA,
      specHash: manifest.specHash,
      sourceHash: manifest.sourceHash,
      requirementsHash: hash(requirements),
      matrixHash: hash(matrix),
      budgetHash: hash(budget),
      sourceEntries,
      surfaces: surfaces.map(({ id, status, directory }) => ({
        id,
        status,
        directory: path.basename(directory),
        files: files.filter((x) => x.surface === id),
      })),
    }),
  );
  return { candidateId, files, status: files.length ? "UNVERIFIED" : "INCOMPLETE" };
}

function copyTree(source, destination) {
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw new Error(`dist 不存在或不是目录 ${source}`);
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`dist 含符号链接 ${entry.name}`);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

export function createPreview({ dist, outputDirectory, runId = null, source = "development" }) {
  const destination = path.resolve(outputDirectory);
  if (fs.existsSync(destination)) throw new Error(`预览目录已存在，拒绝覆盖 ${destination}`);
  const rel = path.relative(dist, destination);
  if (!rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)))
    throw Error("预览目录不能位于输入目录内");
  const original = listFiles(dist);
  if (!original.some((entry) => entry.path === "index.html" && entry.bytes)) throw Error("预览缺少网页入口");
  copyTree(path.resolve(dist), path.join(destination, "web-preview"));
  const files = listFiles(path.join(destination, "web-preview"));
  if (JSON.stringify(original) !== JSON.stringify(files)) throw Error("预览副本与输入不一致");
  const preview = {
    schema: "audiolens-live-web-preview.v1",
    status: "UNVERIFIED",
    source,
    runId,
    generatedUtc: now(),
    dist: path.resolve(dist),
    files,
    limitations: ["开发版预览未完成 W 全部功能断言、T03、T06、T07、T13 及硬件复核"],
  };
  write(path.join(destination, "WEB_PREVIEW.json"), preview);
  return { ...preview, outputDirectory: destination };
}

export function findLatestRun(base = runs) {
  const latest = path.join(base, "latest.json");
  if (!fs.existsSync(latest)) throw new Error("缺少 live:plan 生成的 latest.json");
  const pointer = read(latest);
  if (!pointer.runId || !/^[\w-]+$/.test(pointer.runId)) throw new Error("latest.json 的 runId 无效");
  const directory = safe(base, pointer.runId);
  const manifestPath = safe(directory, "manifest.json");
  if (!fs.existsSync(manifestPath) || pointer.manifestHash !== hash(manifestPath))
    throw new Error("最新候选运行清单散列不符");
  const manifest = read(manifestPath);
  if (
    manifest.specHash !== specHash ||
    manifest.runId !== pointer.runId ||
    manifest.candidateId !== pointer.candidateId
  )
    throw Error("运行索引或规范不匹配");
  for (const key of ["requirements", "matrix", "cells", "budget"]) {
    if (hash(safe(directory, key + ".json")) !== manifest[key + "Hash"]) throw Error("清单散列不符 " + key);
  }
  if (
    hash(path.join(root, "tests/live/matrix.v1.json")) !== manifest.matrixHash ||
    hash(path.join(root, "config/live-budget.v1.json")) !== manifest.budgetHash
  )
    throw Error("工作区矩阵或预算变化");
  return { runId: pointer.runId, directory, manifest };
}

export function expectedReleaseInputs(base = root, web = path.join(base, "dist-product")) {
  const inputs = path.join(base, "release-inputs");
  return [
    ["W", "web", ["index.html", "THIRD_PARTY_NOTICES.md"]],
    [
      "N",
      "windows-local",
      [
        "AudioLens.exe",
        "audiolens-engine.exe",
        "audiolens-pipe-guard.node",
        "node.exe",
        "native-host.mjs",
        "index.html",
        "contracts/live/parameters.v1.json",
      ],
    ],
    ["D", "windows-desktop", ["audiolens-desktop.exe", "WebView2Loader.dll"]],
    ["C", "cli", ["audiolens.exe", "node.exe", "offline-render.mjs"]],
    ["R", "remote", ["index.html", "remote.mjs", "contracts/live/parameters.v1.json"]],
    ["licenses", "licenses", ["THIRD_PARTY_NOTICES.md"]],
  ].map(([id, name, required]) => ({ id, name, required, directory: id === "W" ? web : path.join(inputs, name) }));
}

export function missingSurfaceInputs(surfaces) {
  return surfaces.filter(({ directory, required = [] }) => {
    const files = listFiles(directory);
    return !files.length || required.some((name) => !files.some((f) => f.path === name && f.bytes > 0));
  });
}

export function runReleaseBuild(receipt) {
  const result = spawnSync(process.execPath, ["scripts/live/isolated.mjs", "build:product"], {
    cwd: root,
    env: { ...process.env, AUDIOLENS_BUILD_RECEIPT: receipt },
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    command: "node scripts/live/isolated.mjs build:product",
    dest: result.status === 0 ? read(receipt).dest : null,
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function sourceManifestEntries() {
  const entries = sourceFiles();
  for (const required of [
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "package-lock.json",
    "vite.config.ts",
    "native/engine/src/main.rs",
  ]) {
    if (!entries.some(([file]) => file === required)) throw Error("冻结源码缺少 " + required);
  }
  return entries;
}
