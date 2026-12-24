import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { read, root, hash, sourceFiles, write, sha, now, print, safe } from "./io.mjs";
import { findLatestRun, listFiles } from "./candidate.mjs";
if (process.version !== "v22.19.0") throw Error("请使用 Node 22.19.0");
const { runId, manifest, directory } = findLatestRun();
const tasksRequested = process.argv.slice(2);
const original = tasksRequested[0] === "--original";
if (original) tasksRequested.shift();
const regression = tasksRequested[0] === "--regression";
if (regression && tasksRequested.length !== 1) throw Error("全量回归不得指定筛选项");
const base = path.join(root, "artifacts/live-sandboxes", runId);
const source = original ? path.join(base, "original") : root;
const tree = original ? read(safe(directory, "L00/attempt-1/files.json")) : sourceFiles(),
  sourceHash = sha(JSON.stringify(tree));
if (original && sourceHash !== manifest.sourceHash) throw Error("原版源码摘要不一致");
fs.mkdirSync(base, { recursive: true });
const dest = fs.mkdtempSync(path.join(base, original ? "baseline-" : "work-"));
const cwd = path.join(dest, "AudioLens");
for (const [name, digest] of tree) {
  const target = safe(cwd, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(safe(source, name), target, fs.constants.COPYFILE_EXCL);
  if (hash(target) !== digest) throw Error("复制校验失败 " + name);
}
if (!fs.existsSync(path.join(cwd, "tests/fixtures/input/classroom.wav"))) throw Error("缺少原始测试夹具");
const npm = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
const tasks = {
  nodeVersion: ["--version"],
  npmVersion: [npm, "--version"],
  installBrowser: [npm, "exec", "--", "playwright", "install", "chromium"],
  ci: [npm, "ci"],
  alt: ["node_modules/@playwright/test/cli.js", "test", "--config", "scripts/live/alternate.config.ts"],
  product: [
    "node_modules/@playwright/test/cli.js",
    "test",
    "--config",
    "playwright.product.config.ts",
    "agent-settings.spec.ts",
  ],
  chrome: ["scripts/live/browser.mjs", "--surface", "W", "--browser", "chrome"],
  edge: ["scripts/live/browser.mjs", "--surface", "W", "--browser", "msedge"],
};
const results = [];
const sequence = regression
  ? [
      "nodeVersion",
      "npmVersion",
      "ci",
      "installBrowser",
      "lint",
      "format:check",
      "typecheck",
      "agent:typecheck",
      "portable:check",
      "test:unit",
      "test:contract",
      "build",
      "test:e2e",
      "build:product",
      "test:e2e:product",
      "perf",
      "bench",
      "eval:agent",
      "preset:eval",
      "package:windows",
    ]
  : ["ci", ...tasksRequested];
const archive = regression ? fs.mkdtempSync(safe(directory, "review/studio-regression-")) : undefined;
if (archive) {
  write(path.join(archive, "START.json"), { runId, sourceHash, startedUtc: now(), sequence });
  write(path.join(archive, "files.json"), tree);
}
print({ dest, sourceHash });
if (process.env.AUDIOLENS_BUILD_RECEIPT) write(process.env.AUDIOLENS_BUILD_RECEIPT, { dest, sourceHash });
for (const task of sequence) {
  if (!/^[\w:-]+$/.test(task)) throw Error(task);
  const command = tasks[task] ?? [npm, "run", task];
  const fd = fs.openSync(path.join(dest, task.replaceAll(":", "-") + ".log"), "wx");
  const startedUtc = now(),
    t = performance.now();
  const p = spawnSync(process.execPath, command, {
    cwd,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: "1", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false" },
  });
  fs.closeSync(fd);
  const summary = {
    task,
    command,
    startedUtc,
    endedUtc: now(),
    exitCode: p.status,
    logSha256: hash(path.join(dest, task.replaceAll(":", "-") + ".log")),
    error: p.error?.message,
    elapsedMonotonicMs: performance.now() - t,
  };
  results.push(summary);
  if (p.status === 0 && ["build", "build:product"].includes(task)) {
    const folder = task === "build" ? "dist" : "dist-product";
    const inventory = path.join(dest, folder + ".json");
    write(inventory, listFiles(path.join(cwd, folder)));
    summary.inventoryHash = hash(inventory);
  }
  print(summary);
  write(path.join(dest, "commands.json"), { sourceHash, results }, true);
  if (archive) {
    const entry = path.join(archive, String(results.length).padStart(2, "0"));
    write(path.join(entry, "command.json"), summary);
    fs.copyFileSync(
      path.join(dest, task.replaceAll(":", "-") + ".log"),
      path.join(entry, "output.log"),
      fs.constants.COPYFILE_EXCL,
    );
    if (hash(path.join(entry, "output.log")) !== summary.logSha256) throw Error("归档后日志不符");
    const paths = {
      "test:unit": ["artifacts/test/unit.json", "coverage"],
      "test:contract": ["artifacts/test/contract.json"],
      "test:e2e": ["artifacts/test/e2e.json"],
      "test:e2e:product": ["artifacts/test/product-e2e.json"],
      perf: ["artifacts/perf/report.json"],
      bench: ["artifacts/perf/bench.json"],
      "eval:agent": ["artifacts/agent"],
      "preset:eval": ["artifacts/presets"],
    };
    for (const rel of paths[task] ?? []) {
      const file = safe(cwd, rel);
      if (fs.existsSync(file))
        fs.cpSync(file, path.join(entry, path.basename(rel)), { recursive: true, force: false, errorOnExist: true });
      else if (p.status === 0) throw Error("未找到应归档的输出 " + rel);
    }
    if (task === "package:windows" && p.status === 0) {
      const zip = path.join(dest, "AudioLens-发行版", "AudioLens-Windows-x64.zip");
      write(path.join(entry, "package.json"), {
        file: path.basename(zip),
        bytes: fs.statSync(zip).size,
        sha256: hash(zip),
      });
    }
  }
  if (p.status !== 0) {
    process.exitCode = 1;
    if (["ci", "build", "build:product"].includes(task)) break;
  }
}
if (archive) {
  const result = {
    runId,
    archive: path.basename(archive),
    work: path.basename(dest),
    sourceHash,
    official: false,
    endedUtc: now(),
    executed: results.length,
    failures: results.filter((r) => r.exitCode !== 0).map((r) => r.task),
    exitCode: process.exitCode ?? 0,
  };
  write(path.join(archive, "summary.json"), result);
  print(result);
}
