import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, read, root, safe, sha, write } from "./io.mjs";
import { inventory, metadata } from "./judges/t06-disk.mjs";
import { inspectNativeTake } from "./judges/t06-native.mjs";
import { project } from "./native-cli-check.mjs";
import { startHost } from "./native-host.mjs";

const cli = "native/target/release/audiolens.exe";
const execute = promisify(execFile);
const gain = "input.gainDb";
const challenge = () => randomBytes(4).toString("hex").toUpperCase();

function frame(value) {
  assert.match(value, /^(0|[1-9]\d{0,19})$/);
  const n = BigInt(value);
  assert.ok(n < 2n ** 64n);
  return n;
}

export function developmentDist(args) {
  assert.equal(args.length, 3);
  assert.equal(args[0], "--development");
  assert.equal(args[1], "--dist");
  assert.ok(args[2].trim() && !args[2].startsWith("-"));
  return resolve(args[2]);
}

export function webCommand({ sessionId, epoch, revision, recordingVersion }, operation, code) {
  return {
    version: 1,
    requestId: randomUUID(),
    sessionId,
    epoch,
    baseRevision: revision,
    operation,
    args: { recordingVersion, ...(code && { challenge: code }) },
  };
}

// 只保留确定的枚举、计数与帧位置，绝不写入原始消息或异常文本。
export function summary(data) {
  const result = project(data, [gain]);
  const recording = data.recording ?? data.effectiveValues?.recording;
  const frames = data.recordingInfo?.frames ?? data.effectiveValues?.frames;
  if (["active", "paused", "off"].includes(recording)) result.recording = recording;
  if (Number.isSafeInteger(data.recordingVersion)) result.recordingVersion = data.recordingVersion;
  if (typeof frames === "string" && /^\d{1,20}$/.test(frames)) result.frames = frames;
  return result;
}

export function checkReceipt(before, after, receipt, requestId, recording) {
  const { appliedFrame, effectiveValues } = receipt;
  const { frames, takeId } = effectiveValues;
  assert.match(takeId, /^take-[0-9a-f]{32}$/);
  frame(frames);
  assert.ok(frame(before.frame) <= frame(appliedFrame) && frame(appliedFrame) <= frame(after.frame));
  assert.deepEqual(receipt, {
    status: "applied",
    requestId,
    epoch: before.epoch,
    revision: before.revision,
    appliedFrame,
    recordingVersion: before.recordingVersion + 1,
    effectiveValues: { recording, takeId, frames },
  });
  assert.equal(after.recordingVersion, receipt.recordingVersion);
  assert.equal(after.recording, recording);
  assert.equal(after.revision, before.revision);
  assert.equal(after.epoch, before.epoch);
  if (before.recording === "off") assert.equal(frames, "0");
  else assert.equal(before.recordingInfo.id, takeId);
  if (recording !== "off") {
    assert.equal(after.recordingInfo.id, takeId);
    assert.equal(after.recordingInfo.failure, null);
    assert.ok(frame(after.recordingInfo.frames) >= frame(frames));
    if (recording === "paused") assert.equal(after.recordingInfo.frames, frames);
  }
}

export function checkPaused(first, last) {
  assert.equal(first.recording, "paused");
  assert.equal(last.recording, "paused");
  assert.equal(last.recordingInfo.id, first.recordingInfo.id);
  assert.equal(last.recordingVersion, first.recordingVersion);
  assert.equal(last.recordingInfo.frames, first.recordingInfo.frames);
  assert.ok(frame(last.frame) > frame(first.frame));
  assert.ok(last.callbacks > first.callbacks);
}

export function checkSilence(take, rate, frames) {
  assert.equal(take.format, "audiolens-native-pcm-v1");
  assert.equal(take.rate, rate);
  assert.equal(take.frames, frames);
  assert.deepEqual(
    take.tracks.map((t) => t.id),
    ["raw1", "raw2", "raw3", "raw4", "voice", "mix"],
  );
  // inspectNativeTake 已逐段验证 WAV 头与 PCM 长度；独立构造双声道 float32 零流摘要。
  const zero = Buffer.alloc(65536);
  const digest = createHash("sha256");
  const bytes = Number(frame(frames)) * 8;
  assert.ok(bytes > 0 && bytes <= rate * 8 * 300);
  for (let remaining = bytes; remaining > 0; remaining -= zero.length) digest.update(zero.subarray(0, remaining));
  const expected = digest.digest("hex");
  for (const track of take.tracks) {
    assert.equal(track.frames, frames);
    assert.equal(track.rate, rate);
    assert.equal(track.pcm, expected);
  }
}

export function checkTimeline(rows, { start, patch, pause, resume, emergency, stop }) {
  const events = rows.filter((e) => !["graph", "clock"].includes(e.kind));
  const kinds = ["record", "patch", "pause", "resume", "emergency", "stop"];
  assert.deepEqual(
    events.map((e) => e.kind),
    kinds,
  );
  const receipts = [start, patch, pause, resume, emergency, stop];
  const first = frame(pause.appliedFrame) - frame(start.appliedFrame);
  const second = frame(stop.appliedFrame) - frame(resume.appliedFrame);
  assert.ok(first > 0n && second > 0n && frame(resume.appliedFrame) > frame(pause.appliedFrame));
  assert.equal(pause.effectiveValues.frames, String(first));
  assert.equal(resume.effectiveValues.frames, String(first));
  assert.equal(stop.effectiveValues.frames, String(first + second));
  for (const [i, event] of events.entries()) {
    assert.equal(event.frame, receipts[i].appliedFrame);
    const offset =
      i < 3 ? frame(event.frame) - frame(start.appliedFrame) : first + frame(event.frame) - frame(resume.appliedFrame);
    assert.equal(event.sessionFrame, String(offset));
  }
  const data = events[1].data;
  assert.equal((data.effectiveValues ?? data.patch ?? data.values ?? data)[gain], -3);
  return events.map(({ kind, frame, sessionFrame }) => ({ kind, frame, sessionFrame }));
}

function inspect(recordDir, initial, receipts, secrets) {
  const { takeId, frames } = receipts.stop.effectiveValues;
  inventory(recordDir, [takeId]);
  const dir = safe(recordDir, takeId);
  const take = inspectNativeTake(dir);
  checkSilence(take, initial.rate, frames);
  const index = join(dir, "session.json");
  assert.equal(read(index).epoch, initial.epoch);
  const log = metadata(join(dir, "events.ndjson")).toString("utf8");
  assert.ok(!secrets.some((value) => log.includes(value)));
  assert.doesNotMatch(log, /bearer |"(?:token|authorization|challenge)"/i);
  const events = checkTimeline(log.trim().split("\n").map(JSON.parse), receipts);
  return { ...take, events, eventsSha256: sha(log), sessionSha256: hash(index) };
}

function clients(report, origin, pipe) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  let token;
  async function http(route, body, expected = [200]) {
    const response = await fetch(`${origin}/api/live/v1/${route}`, {
      method: body ? "POST" : "GET",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    const data = await response.json();
    if (body) report.log.push({ step: report.step, http: response.status, ...summary(data) });
    assert.ok(expected.includes(response.status));
    if (response.status === 409) assert.equal(data.reasonCode, "REVISION_CONFLICT");
    if (route === "authorize") {
      assert.match(data.token, /^[\w-]{43}$/);
      token = data.token;
    }
    return data;
  }
  async function run(args, denied = false) {
    const flags = ["--json", "--pipe", pipe, "--timeout-ms", "15000", "--retries", "0"];
    const entry = { step: report.step, cli: args[0] };
    report.log.push(entry);
    const result = await execute(join(root, cli), [...args, ...flags], {
      windowsHide: true,
      timeout: 17000,
      env: { SystemRoot: process.env.SystemRoot },
    }).catch((error) => error);
    entry.exitCode = result instanceof Error ? result.code : 0;
    if (denied) {
      assert.equal(entry.exitCode, 3);
      assert.equal(JSON.parse(result.stderr).reasonCode, "APPROVAL_REQUIRED");
      entry.reason = "APPROVAL_REQUIRED";
      return;
    }
    assert.equal(entry.exitCode, 0);
    assert.equal(result.stderr, "");
    const data = JSON.parse(result.stdout);
    entry.result = summary(data.snapshot ?? data);
    return data;
  }
  return { http, run };
}

async function roundtrip(report, host, pipe, recordDir, secrets) {
  assert.equal(host.ipc, pipe);
  const { http, run } = clients(report, host.origin, pipe);
  report.step = "authorize";
  const { sessionId, token } = await http("authorize", { challenge: secrets[0] });
  secrets.push(token);
  const pid = host.pid;
  assert.ok(pid > 0 && pid !== process.pid);
  report.enginePid = pid;
  async function snapshot() {
    const s = await http(`sessions/${encodeURIComponent(sessionId)}`);
    assert.equal(s.sessionId, sessionId);
    assert.equal(host.pid, pid);
    assert.equal(s.state, "running");
    assert.equal(s.mode, "silence");
    assert.equal(s.inputId, null);
    assert.ok(Number.isSafeInteger(s.recordingVersion));
    return s;
  }
  async function advance(before) {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      await delay(40);
      const s = await snapshot();
      assert.equal(s.recording, before.recording);
      assert.equal(s.recordingVersion, before.recordingVersion);
      if (s.recording === "paused") assert.equal(s.recordingInfo.frames, before.recordingInfo.frames);
      if (frame(s.frame) - frame(before.frame) >= BigInt(Math.ceil(before.rate / 10))) {
        assert.ok(s.callbacks > before.callbacks);
        if (s.recording === "active") assert.ok(frame(s.recordingInfo.frames) > frame(before.recordingInfo.frames));
        report.log.push({ step: report.step, ...summary(s) });
        return s;
      }
    }
    throw Error("TIMEOUT");
  }
  const initial = await snapshot();
  assert.equal(initial.canRecord, true);
  assert.equal(initial.recording, "off");
  assert.equal(initial.emergency, false);
  report.initial = summary(initial);
  report.step = "deny-default";
  await run(["record", "start"], true);
  assert.equal(report.approvalCalls, 0);
  assert.equal((await snapshot()).recordingVersion, initial.recordingVersion);
  inventory(recordDir, []);

  report.step = "start";
  const record = (action) => run(["record", action, "--request-approval", "--request-id", `check_${action}`]);
  const start = await record("start");
  const active = await snapshot();
  checkReceipt(initial, active, start, "check_start", "active");
  assert.equal(report.approvalCalls, 1);
  report.step = "stale-version";
  await http("commands", webCommand(initial, "pauseRecording"), [409]);
  const live = await advance(active);
  assert.equal(live.sequence, active.sequence);
  assert.equal(live.recordingInfo.startFrame, start.appliedFrame);

  report.step = "gain";
  assert.notEqual(live.params[gain], -3);
  const patch = await run(["param", gain, "-3", "--request-id", "check_gain"]);
  assert.equal(patch.status, "applied");
  assert.equal(patch.requestId, "check_gain");
  assert.equal(patch.epoch, live.epoch);
  assert.equal(patch.revision, live.revision + 1);
  assert.deepEqual(patch.effectiveValues, { [gain]: -3 });
  const event = await run(["watch", "--after", String(live.sequence), "--count", "1"]);
  assert.deepEqual(event, {
    sequence: live.sequence + 1,
    epoch: live.epoch,
    revision: patch.revision,
    kind: "applied",
    frame: patch.appliedFrame,
    payload: patch,
  });
  const edited = await snapshot();
  assert.equal(edited.params[gain], -3);
  assert.equal(edited.revision, patch.revision);
  assert.equal(edited.recordingVersion, live.recordingVersion);
  assert.ok(frame(live.frame) <= frame(patch.appliedFrame) && frame(patch.appliedFrame) <= frame(edited.frame));
  report.step = "stale-revision";
  await http("commands", webCommand(live, "pauseRecording"), [409]);
  report.step = "pause";
  const pauseCommand = webCommand(edited, "pauseRecording");
  const pause = await http("commands", pauseCommand);
  const paused = await snapshot();
  checkReceipt(edited, paused, pause, pauseCommand.requestId, "paused");
  assert.equal(report.approvalCalls, 1);
  report.log.push({ step: report.step, ...summary(paused) });
  const frozen = await advance(paused);
  checkPaused(paused, frozen);
  report.step = "resume";
  const resumeCommand = webCommand(frozen, "resumeRecording", secrets[1]);
  const resume = await http("commands", resumeCommand);
  const resumed = await snapshot();
  checkReceipt(frozen, resumed, resume, resumeCommand.requestId, "active");
  assert.equal(report.approvalCalls, 2);
  report.step = "duplicate";
  const duplicate = await http("commands", resumeCommand, [200, 409]);
  if (duplicate.reasonCode !== "REVISION_CONFLICT") assert.deepEqual(duplicate, resume);
  assert.equal(report.approvalCalls, 2);
  const continued = await advance(resumed);
  assert.equal(continued.sequence, resumed.sequence);
  report.step = "emergency";
  const emergency = await http("emergency", {});
  assert.equal(emergency.status, "applied");
  assert.equal(emergency.emergency, true);
  const muted = await snapshot();
  assert.equal(muted.emergency, true);
  assert.equal(muted.recording, "active");
  await advance(muted);
  report.step = "record-stop";
  const stop = await record("stop");
  const off = await snapshot();
  checkReceipt(muted, off, stop, "check_stop", "off");
  assert.equal(report.approvalCalls, 2);
  const running = await advance(off);
  assert.equal(running.emergency, true);
  const status = await run(["status"]);
  assert.equal(status.enginePid, pid);
  assert.equal(status.serverPid, process.pid);
  assert.equal(status.active, true);
  assert.equal(status.snapshot.recording, "off");
  assert.equal(status.snapshot.state, "running");
  report.step = "stop";
  assert.deepEqual(await run(["stop"]), { state: "idle", exitCode: 0 });
  report.step = "disk";
  report.take = inspect(recordDir, initial, { start, patch, pause, resume, emergency, stop }, secrets);
}

async function collect(report, dist, recordDir) {
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomUUID()}`;
  const secrets = [challenge(), challenge()];
  const host = await startHost({
    dist,
    ipc: true,
    pipe,
    recordDir,
    approve: (code, signal) => report.step === "authorize" && code === secrets[0] && !signal.aborted,
    async approveRecording({ action, challenge: code, mode, source }, signal) {
      report.approvalCalls++;
      if (signal.aborted || mode !== "silence" || typeof code !== "string" || !/^[A-F0-9]{8}$/.test(code)) return false;
      if (report.step === "start" && report.approvalCalls === 1 && action === "startRecording" && source === "pipe") {
        secrets.push(code);
        return true;
      }
      return (
        report.step === "resume" &&
        report.approvalCalls === 2 &&
        action === "resumeRecording" &&
        source === "web" &&
        code === secrets[1]
      );
    },
  });
  try {
    await roundtrip(report, host, pipe, recordDir, secrets);
  } finally {
    assert.equal((await host.close()).exitCode, 0);
  }
}

async function main() {
  const start = performance.now();
  const dist = developmentDist(process.argv.slice(2));
  assert.equal(process.version, "v22.19.0");
  assert.equal(process.platform, "win32");
  const { directory, manifest } = findLatestRun();
  assert.equal(manifest.status, "DEVELOPMENT");
  const { inventory: assets } = await import("../portable-files.ts");
  const product = assets(dist);
  assert.ok(Object.keys(product).some((file) => /^assets\/NativeConsole-[\w-]+\.js$/.test(file)));
  mkdirSync(safe(directory, "review"), { recursive: true });
  const out = mkdtempSync(safe(directory, "review/resident-takes-"));
  const report = {
    runId: manifest.runId,
    candidateId: manifest.candidateId,
    official: false,
    scope: "仅开发诊断：常驻 N 数字静音、模拟审批，不是人工批准或物理音频证据",
    startedUtc: now(),
    productSha256: sha(JSON.stringify(product)),
    step: "preflight",
    status: "FAIL",
    approvalCalls: 0,
    log: [],
  };
  write(join(out, "START.json"), report);
  try {
    const sources = [
      cli,
      "scripts/live/native-recording.mjs",
      "scripts/live/native-commands.mjs",
      "scripts/live/native-route.mjs",
      "scripts/live/judges/t06-native.mjs",
      "native/target/release/audiolens-engine.exe",
      "native/target/release/audiolens-pipe-guard.node",
      "scripts/live/native-host.mjs",
      "scripts/live/native-bridge.mjs",
      "scripts/live/native-ipc.mjs",
      "scripts/live/local-http.mjs",
      "scripts/live/resident-record-check.mjs",
    ];
    report.hashes = Object.fromEntries(sources.map((name) => [name, hash(join(root, name))]));
    const recordDir = join(out, "takes");
    mkdirSync(recordDir);
    await collect(report, dist, recordDir);
    report.step = "complete";
    report.status = "DIAGNOSTIC";
  } catch (error) {
    report.line = error.stack?.match(/resident-record-check\.mjs:(\d+):/)?.[1];
    process.exitCode = 1;
  }
  report.endedUtc = now();
  report.elapsedMonotonicMs = performance.now() - start;
  report.exitCode = report.status === "DIAGNOSTIC" ? 0 : 1;
  const file = report.exitCode === 0 ? "result.json" : "FAILED.json";
  write(join(out, file), report);
  const { status, step, line } = report;
  print({
    status,
    step,
    line,
    official: false,
    review: `review/${basename(out)}/${file}`,
    sha256: hash(join(out, file)),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => {
    print({ status: "FAIL", official: false, reason: "DEVELOPMENT_PREFLIGHT_OR_REPORT_FAILED" });
    process.exitCode = 1;
  });
}
