import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { findLatestRun } from "./candidate.mjs";
import { files, hash, now, print, read, root, safe, sha, sourceFiles, write } from "./io.mjs";
import { compare, fixture, fixtureHash, order, schema } from "./studio-compare-check.mjs";

const [mode, option, work, ...rest] = process.argv.slice(2);
assert.ok(
  mode === "--development" && option === "--work" && /^work-[A-Za-z0-9]{6}$/.test(work) && !rest.length,
  "usage: node scripts/live/studio-compare.mjs --development --work work-XXXXXX",
);
assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
assert.equal(process.version, "v22.19.0");
const npm = path.join(path.dirname(process.execPath), "node_modules/npm");
const npmVersion = read(path.join(npm, "package.json")).version;
assert.ok(parseInt(npmVersion, 10) >= 10);
const { directory, manifest, runId } = findLatestRun();
const base = safe(root, `artifacts/live-sandboxes/${runId}`);
const original = read(safe(directory, "L00/attempt-1/files.json"));
assert.equal(sha(JSON.stringify(original)), manifest.sourceHash);
const candidate = sourceFiles();
const sourceHash = sha(JSON.stringify(candidate));
const names = { baseline: "baseline-Olt8Bh", candidate: work };

// 不在既有副本执行 npm 脚本。逐项验证隔离副本与安装回执，并拒绝能改变模块解析的额外源码。
function verify(side) {
  const tree = side === "baseline" ? original : candidate;
  const sandbox = safe(base, names[side]);
  const cwd = safe(sandbox, "AudioLens");
  const receipt = safe(sandbox, "commands.json");
  const commands = read(receipt);
  assert.equal(commands.sourceHash, sha(JSON.stringify(tree)), `stale ${side} sandbox`);
  const ci = commands.results.find((row) => row.task === "ci");
  assert.equal(ci?.exitCode, 0);
  assert.deepEqual(ci.command, [path.join(npm, "bin/npm-cli.js"), "ci"]);
  assert.equal(hash(safe(sandbox, "ci.log")), ci.logSha256);
  const index = new Map(tree);
  assert.equal(index.get(fixture), fixtureHash);
  for (const [name, digest] of tree) assert.equal(hash(safe(cwd, name)), digest, `${side}: ${name}`);
  for (const file of files(safe(cwd, "src"))) assert.ok(index.has(`src/${file}`), `extra module: ${file}`);
  const tsx = read(safe(cwd, "node_modules/tsx/package.json")).version;
  assert.equal(tsx, read(safe(cwd, "package-lock.json")).packages["node_modules/tsx"].version);
  return {
    cwd,
    sourceHash: commands.sourceHash,
    receiptHash: hash(receipt),
    lockHash: index.get("package-lock.json"),
    tsx,
  };
}

const review = safe(directory, "review");
fs.mkdirSync(review, { recursive: true });
const archive = fs.mkdtempSync(path.join(review, "studio-compare-"));
const save = (name, value) => write(safe(archive, name), value);
const identity = { schema, runId, official: false, mode, sourceHash, names, archive: path.basename(archive) };
print(identity);
save("START.json", {
  ...identity,
  startedUtc: now(),
  order,
  baselineHash: manifest.sourceHash,
  node: process.version,
  npmVersion,
  nodePath: process.execPath,
  machineHash: sha(os.hostname()),
  cpu: os.cpus()[0].model,
  windows: os.release(),
  fixture,
  fixtureHash,
  sampleRate: 48000,
  frames: 48000,
  channels: 2,
  format: "planar-f32le",
  timed: "one cold processProduct with metricsBefore per fresh Node process; hrtime ns",
  untimed: "imports, WAV decode, default params, measure, sampler startup, output validation and I/O",
  memory:
    "Windows PrivateMemorySize64 of renderer PID; max from initial through final snapshot, 2ms requested sleep; end heapUsed separate",
  csv: "pid,QPCFrequency,beforeTicks,afterTicks,privateCommitBytes",
  limits: { medianNsRatio: 1.1, maxSampledPrivateCommitRatio: 1.1 },
});

function run() {
  const sources = { baseline: verify("baseline"), candidate: verify("candidate") };
  assert.equal(sources.baseline.tsx, sources.candidate.tsx);
  save("sources.json", sources);
  save("files.json", candidate);
  const rows = [];
  const worker = safe(root, "scripts/live/studio-compare-worker.mjs");
  for (const [index, side] of order.entries()) {
    const slot = safe(archive, `${index}-${side}`);
    fs.mkdirSync(slot);
    const startedUtc = now();
    const args = ["--import", "tsx", worker, slot];
    const result = spawnSync(process.execPath, args, {
      cwd: sources[side].cwd,
      encoding: "utf8",
      timeout: 100000,
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "", TSX_DISABLE_CACHE: "1" },
    });
    write(path.join(slot, "command.json"), {
      index,
      side,
      args,
      startedUtc,
      endedUtc: now(),
      exitCode: result.status,
      pid: result.pid,
      stdout: result.stdout,
      stderr: result.stderr,
      error: result.error?.message,
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr || "render failed");
    const row = read(safe(slot, "render.json"));
    assert.equal(row.pid, result.pid);
    const output = safe(slot, "output.f32");
    assert.equal(fs.statSync(output).size, 48000 * 2 * 4);
    assert.equal(hash(output), row.outputHash);
    rows.push({ ...row, index, side, startedUtc, exitCode: result.status });
  }
  save("raw.json", { ...identity, rows });
  assert.deepEqual({ baseline: verify("baseline"), candidate: verify("candidate") }, sources);
  assert.equal(sha(JSON.stringify(sourceFiles())), sourceHash, "workspace changed");
  return compare(read(safe(archive, "raw.json")));
}

try {
  const comparison = run();
  const exitCode = comparison.withinLimits ? 0 : 1;
  const summary = { ...identity, endedUtc: now(), comparison, exitCode };
  save("summary.json", summary);
  print(summary);
  process.exitCode = exitCode;
} catch (error) {
  save("failure.json", { ...identity, endedUtc: now(), exitCode: 1, error: error.message });
  throw error;
}
