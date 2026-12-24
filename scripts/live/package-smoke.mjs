// 从开发包自身加载宿主和 CLI，工作目录设在包外，避免源仓库补齐缺失资源。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify, parseArgs } from "node:util";
import { findLatestRun, listFiles } from "./candidate.mjs";
import { hash, now, print, read, root, safe, write } from "./io.mjs";
import WebSocket from "ws";

const { values } = parseArgs({ options: { assembly: { type: "string" } } });
if (!/^assembly-[\w-]+$/.test(values.assembly ?? "") || process.version !== "v22.19.0")
  throw Error("请使用 Node 22.19.0 并指定 --assembly assembly-…");
const run = findLatestRun();
const dest = safe(run.directory, `review/${values.assembly}/development`);
const out = fs.mkdtempSync(path.join(run.directory, "review/package-smoke-"));
const start = performance.now();
const record = {
  runId: run.runId,
  candidateId: null,
  official: false,
  assembly: values.assembly,
  startedUtc: now(),
  commands: [],
};
write(path.join(out, "START.json"), record);
const file = (name) => safe(dest, name);
const local = file("windows-local");
const execute = promisify(execFile);
async function command(name, ...args) {
  const t = performance.now();
  const entry = { name, startedUtc: now() };
  record.commands.push(entry);
  try {
    const { stdout, stderr } = await execute(file(name), args, {
      cwd: out,
      encoding: "utf8",
      windowsHide: true,
      timeout: 45000,
      env: { SystemRoot: process.env.SystemRoot, TEMP: out, TMP: out, LOCALAPPDATA: out, USERPROFILE: out },
    });
    entry.exitCode = 0;
    return { stdout, stderr };
  } catch (e) {
    entry.exitCode = e.code ?? null;
    throw Error(`${name} 退出 ${entry.exitCode} ${(e.stderr ?? "").slice(-500)}`);
  } finally {
    entry.elapsedMonotonicMs = performance.now() - t;
  }
}
const cli = async (...args) =>
  JSON.parse((await command("cli/audiolens.exe", ...args, "--json", "--timeout-ms", "30000")).stdout);
async function check() {
  const receipt = read(safe(run.directory, `review/${values.assembly}/result.json`));
  assert.equal(receipt.status, "UNVERIFIED");
  assert.equal(receipt.checksumsHash, hash(file("checksums.json")));
  assert.equal(receipt.sourceHash, read(file("build-inputs.json")).sourceHash);
  assert.equal(receipt.sourceHash, read(file("WEB_PREVIEW.json")).sourceHash);
  const hashes = read(file("checksums.json"));
  const inventory = () =>
    Object.fromEntries(
      listFiles(dest)
        .filter((row) => row.path !== "checksums.json")
        .map((row) => [row.path, row.sha256]),
    );
  assert.deepEqual(inventory(), hashes);
  assert.equal(read(file("WEB_PREVIEW.json")).status, "UNVERIFIED");
  record.verifiedFiles = Object.keys(hashes).length;
  await command("windows-local/AudioLens.exe", "--check-env");
  const help = await command("windows-local/node.exe", file("windows-local/native-host.mjs"), "--help");
  assert.match(help.stdout, /live:native/);
  const remote = await command("windows-local/node.exe", file("remote/remote.mjs"));
  assert.match(remote.stderr, /默认关闭/);
  const { startHost } = await import(pathToFileURL(file("windows-local/native-host.mjs")));
  const host = await startHost({ dist: local, ipc: true, approve: async () => false });
  try {
    const response = await fetch(host.origin + "/");
    assert.equal(response.status, 200);
    assert.match(await response.text(), /name="audiolens-native"/);
    // 打包宿主内联 ws。发送一个无凭据、长度足以触发遮罩解码分支的帧；
    // 若误走可选原生 bufferutil 分支，进程会在遮罩解码时崩溃。此处仅验证解码与拒绝，不授权会话。
    const events = new WebSocket(host.origin.replace("http:", "ws:") + "/api/live/v1/events", {
      origin: host.origin,
    });
    await new Promise((resolve, reject) => events.once("open", resolve).once("error", reject));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("WS_PROBE_TIMEOUT")), 5000);
      events.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      events.send("x".repeat(64));
    });
    assert.equal((await fetch(host.origin + "/")).status, 200);
    const before = await cli("status");
    assert.equal(before.active, false);
    assert.equal(before.enginePid, null);
    const env = JSON.parse((await command("windows-desktop/audiolens-desktop.exe", "--check-env")).stdout);
    assert.equal(env.hostPid, process.pid);
    assert.equal(env.origin, host.origin);
    record.webview2 = env.webview2;
    const wav = path.join(root, "tests/fixtures/input/classroom.wav");
    const digest = hash(wav),
      target = path.join(out, "studio.wav"),
      params = path.join(out, "studio.json");
    const result = await cli(
      "export",
      wav,
      target,
      "--params-out",
      params,
      "--bit-depth",
      "32",
      "--preset",
      "general-enhance",
    );
    assert.equal(result.engine, "studio-product-chain");
    assert.equal(read(params).schemaVersion, 2);
    assert.equal(hash(wav), digest);
    const bytes = fs.readFileSync(target);
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
    assert.equal(bytes.readUInt16LE(20), 3);
    assert.equal(bytes.readUInt16LE(34), 32);
    assert.equal(bytes.readUInt32LE(40), result.inputFrames * result.channels * 4);
    let energy = 0;
    for (let i = 44; i < bytes.length; i += 4) energy += bytes.readFloatLE(i) ** 2;
    assert.ok(Number.isFinite(energy) && energy > 0);
    record.export = {
      frames: result.inputFrames,
      channels: result.channels,
      energy,
      source: digest,
      sha256: hash(target),
    };
    const after = await cli("status");
    assert.equal(after.active, false);
    assert.equal(after.enginePid, null);
    assert.equal(after.serverPid, before.serverPid);
  } finally {
    await host.close();
  }
  assert.deepEqual(inventory(), hashes);
}
try {
  await check();
  record.status = "DIAGNOSTIC";
  record.exitCode = 0;
} catch (error) {
  record.status = "FAIL";
  record.reason = error.stack?.slice(0, 1000);
  record.exitCode = 1;
} finally {
  record.elapsedMonotonicMs = performance.now() - start;
  record.endedUtc = now();
  write(path.join(out, "result.json"), record);
  print({ ...record, out });
  process.exitCode = record.exitCode;
}
