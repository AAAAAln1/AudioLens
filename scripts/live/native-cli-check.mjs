import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, read, root, safe, write } from "./io.mjs";
import { openNative } from "./native-bridge.mjs";
import { startIpc } from "./native-ipc.mjs";

const cli = "native/target/release/audiolens.exe";
const presets = "contracts/live/presets.v1.json";
const gain = "input.gainDb";
const script = fileURLToPath(import.meta.url);
const frame = (value) => {
  assert.equal(typeof value, "string");
  assert.match(value, /^(0|[1-9]\d{0,19})$/);
  const n = BigInt(value);
  assert.ok(n <= 0xffffffffffffffffn);
  return n;
};

export function checkStatus(status, before, after, pid) {
  assert.equal(status.serverPid, process.pid);
  assert.equal(status.enginePid, pid);
  assert.equal(status.active, true);
  assert.equal(status.epoch, before.epoch);
  assert.equal(status.revision, before.revision);
  assert.equal(status.routeState, "silence");
  assert.equal(status.activeOutput, before.outputId);
  assert.equal(status.presetRevision, before.presetRevision ?? null);
  assert.deepEqual(status.muteReasons, before.emergency ? ["EMERGENCY", "SILENCE_MODE"] : ["SILENCE_MODE"]);
  // 心跳可推进帧和回调计数，其他字段在只读请求期间必须一致。
  const s = status.snapshot;
  for (const snapshot of [s, after]) {
    assert.deepEqual(snapshot, { ...before, frame: snapshot.frame, callbacks: snapshot.callbacks });
  }
  assert.ok(frame(before.frame) <= frame(s.frame) && frame(s.frame) <= frame(after.frame));
  assert.ok(before.callbacks <= s.callbacks && s.callbacks <= after.callbacks);
}

export function checkChange(before, after, event, receipt, patch, requestId) {
  const mute = patch === null;
  assert.equal(receipt.status, "applied");
  assert.equal(receipt.epoch, before.epoch);
  assert.equal(receipt.revision, before.revision + Number(!mute));
  assert.ok(frame(receipt.appliedFrame) >= frame(before.frame));
  assert.ok(frame(after.frame) >= frame(receipt.appliedFrame));
  if (mute) assert.equal(receipt.emergency, true);
  else {
    assert.ok(Object.keys(patch).length > 0);
    assert.match(receipt.requestId, /^[\w-]{1,80}$/);
    if (requestId) assert.equal(receipt.requestId, requestId);
    assert.deepEqual(receipt.effectiveValues, patch);
  }
  assert.deepEqual(event, {
    sequence: before.sequence + 1,
    epoch: before.epoch,
    revision: receipt.revision,
    kind: mute ? "emergency" : "applied",
    frame: receipt.appliedFrame,
    payload: receipt,
  });
  assert.deepEqual(after, {
    ...before,
    frame: after.frame,
    callbacks: after.callbacks,
    sequence: event.sequence,
    revision: event.revision,
    emergency: mute || before.emergency,
    params: { ...before.params, ...patch },
  });
}

export function checkWatch(events, watched, initial, final) {
  assert.equal(events.length, 6);
  assert.deepEqual(watched, events);
  let last = frame(initial.frame);
  const kinds = ["applied", "applied", "applied", "applied", "emergency", "state"];
  for (const [i, event] of events.entries()) {
    assert.equal(event.kind, kinds[i]);
    assert.equal(event.epoch, initial.epoch);
    assert.equal(event.sequence, initial.sequence + i + 1);
    assert.equal(event.revision, initial.revision + Math.min(i + 1, 4));
    assert.ok(frame(event.frame) >= last);
    last = frame(event.frame);
  }
  assert.equal(new Set(events.slice(0, 4).map((e) => e.payload.requestId)).size, 4);
  assert.deepEqual(events.at(-1).payload, { state: "idle" });
  assert.equal(events.at(-1).frame, final.frame);
  assert.equal(final.state, "idle");
  assert.equal(final.sequence, events.at(-1).sequence);
  assert.equal(final.revision, events.at(-1).revision);
}

// 仅投影协议中的数值与固定枚举。请求号只在内存中比对。
export function project(data, keys = []) {
  const result = {};
  for (const key of ["epoch", "revision", "sequence", "callbacks", "rate", "periodFrames", "bufferFrames"]) {
    if (Number.isSafeInteger(data?.[key])) result[key] = data[key];
  }
  for (const key of ["frame", "appliedFrame"]) {
    if (typeof data?.[key] === "string" && /^\d{1,20}$/.test(data[key])) result[key] = data[key];
  }
  if (typeof data?.emergency === "boolean") result.emergency = data.emergency;
  if (["running", "idle", "degraded"].includes(data?.state)) result.state = data.state;
  if (["applied", "emergency", "state", "error"].includes(data?.kind)) result.kind = data.kind;
  if (["accepted", "applied", "rejected"].includes(data?.status)) result.status = data.status;
  if (data?.payload) result.receipt = project(data.payload, keys);
  if (data?.effectiveValues) {
    result.values = Object.fromEntries(
      keys.filter((k) => Number.isFinite(data.effectiveValues[k])).map((k) => [k, data.effectiveValues[k]]),
    );
  }
  return result;
}

async function collect(report) {
  const pipe = `\\\\.\\pipe\\AudioLens.Test.${randomUUID()}`;
  const patch = read(join(root, presets)).presets.pop.strong;
  const keys = [...new Set([gain, ...Object.keys(patch)])];
  const events = [];
  const subscribed = Promise.withResolvers();
  let server, cancel, watch, stop;
  const engine = await openNative();
  try {
    report.enginePid = engine.pid;
    const initial = engine.snapshot();
    report.initial = project(initial);
    assert.ok(engine.pid > 0 && engine.pid !== process.pid);
    assert.equal(initial.mode, "silence");
    assert.equal(initial.inputId, null);
    assert.equal(initial.recording, "off");
    assert.equal(initial.state, "running");
    assert.equal(initial.emergency, false);
    assert.ok(frame(initial.frame) > 0n && initial.callbacks > 0);
    assert.equal(engine.capabilities()[gain].backend, "wasapi");
    cancel = engine.subscribe(initial.sequence, (event) => {
      events.push(event);
      report.events.push(project(event, keys));
    });
    report.step = "startIpc";
    server = await startIpc({
      pipe,
      host: {
        pid: engine.pid,
        engine: {
          ...engine,
          subscribe(after, send) {
            const unsubscribe = engine.subscribe(after, send);
            subscribed.resolve(after);
            return unsubscribe;
          },
        },
        async stopEngine() {
          stop = await engine.close();
          return stop;
        },
      },
    });
    assert.equal(server.pipe, pipe);

    function run(...args) {
      const streaming = args[0] === "watch";
      const timeout = streaming ? 30000 : 8000;
      const entry = { args, startedUtc: now() };
      report.commands.push(entry);
      report.step = args[0];
      const start = performance.now();
      return new Promise((resolveResult, reject) => {
        const child = execFile(
          join(root, cli),
          [...args, "--json", "--pipe", pipe, "--timeout-ms", String(timeout), "--retries", "0"],
          { timeout: timeout + 2000, windowsHide: true, env: { SystemRoot: process.env.SystemRoot } },
          (error, stdout, stderr) => {
            entry.elapsedMs = performance.now() - start;
            entry.exitCode = child.exitCode;
            try {
              if (error || stderr) {
                const reason = JSON.parse(stderr || "{}").reasonCode;
                if (/^[A-Z_]{2,32}$/.test(reason)) entry.reason = reason;
                throw Error("CLI_FAILED");
              }
              assert.equal(child.exitCode, 0);
              if (streaming) {
                const rows = stdout
                  .trim()
                  .split(/\r?\n/)
                  .map((line) => JSON.parse(line));
                entry.events = rows.map((e) => project(e, keys));
                resolveResult(rows);
              } else {
                const data = JSON.parse(stdout);
                entry.result = project(data, keys);
                resolveResult(data);
              }
            } catch (failure) {
              reject(failure);
            }
          },
        );
        entry.pid = child.pid;
      });
    }
    async function status() {
      const before = engine.snapshot();
      const data = await run("status");
      checkStatus(data, before, engine.snapshot(), engine.pid);
      report.commands.at(-1).snapshot = project(data.snapshot);
    }
    await status();
    const route = await run("route", "check");
    assert.equal(route.checked, true);
    assert.equal(route.mode, "silence");
    assert.equal(route.epoch, initial.epoch);
    assert.equal(route.revision, initial.revision);
    assert.deepEqual(route.input, { state: "inactive", reasonCode: "SILENCE_MODE" });
    assert.equal(route.output.state, "ok");
    assert.equal(route.output.rate, initial.rate);
    assert.equal(route.systemWrites, 0);
    assert.equal(route.physicalPlayback, "unknown");
    report.route = {
      output: project(route.output),
      systemWrites: route.systemWrites,
      playback: route.physicalPlayback,
    };
    assert.equal(engine.snapshot().sequence, initial.sequence);

    // 等待真实订阅建立，避免把历史补发当成实时推送。
    watch = run("watch", "--after", String(initial.sequence), "--count", "6");
    assert.equal(await Promise.race([subscribed.promise, watch]), initial.sequence);
    async function change(args, expected, id) {
      const before = engine.snapshot();
      const count = events.length;
      const reply = await run(...args, ...(id ? ["--request-id", id] : []));
      if (args[0] === "preset") {
        assert.equal(reply.preset, "pop");
        assert.equal(reply.strength, "strong");
        delete reply.preset;
        delete reply.strength;
        delete reply.presetName;
        delete reply.skippedUnsupported;
      }
      assert.equal(events.length, count + 1);
      checkChange(before, engine.snapshot(), events[count], reply, expected, id);
      await status();
    }
    const edit = { [gain]: -3 };
    assert.notEqual(initial.params[gain], edit[gain]);
    await change(["param", gain, "-3"], edit, "gain_check");
    await change(["undo"], { [gain]: initial.params[gain] });
    await change(["redo"], edit);
    const { params } = engine.snapshot();
    const caps = engine.capabilities();
    const changes = Object.entries(patch).filter(
      ([key, value]) => caps[key]?.supported && Object.hasOwn(params, key) && params[key] !== value,
    );
    await change(["preset", "apply", "pop", "strong"], Object.fromEntries(changes), "preset_check");
    await change(["mute", "on"], null);
    const stopped = await run("stop");
    assert.deepEqual(stopped, { state: "idle", exitCode: 0 });
    assert.equal(stop.exitCode, 0);
    assert.equal(stop.frame, engine.snapshot().frame);
    assert.equal((await engine.closed)[0], 0);
    report.step = "watch";
    report.final = project(engine.snapshot());
    checkWatch(events, await watch, initial, engine.snapshot());
    assert.ok(frame(stop.frame) > frame(initial.frame));
    report.step = "complete";
  } finally {
    cancel?.();
    try {
      await server?.close();
    } finally {
      const closed = await engine.close();
      report.engineExitCode = closed.exitCode;
      await watch?.catch(() => {});
    }
  }
}

async function main() {
  const { manifest, directory } = findLatestRun();
  const out = mkdtempSync(safe(directory, "review/native-cli-"));
  const start = performance.now();
  const report = {
    runId: manifest.runId,
    candidateId: manifest.candidateId,
    official: false,
    scope: "F33 N + CLI 隔离管道，默认 WASAPI 数字静音，仅验证控制事务，未验证物理声音",
    startedUtc: now(),
    hostPid: process.pid,
    node: process.version,
    step: "preflight",
    status: "FAIL",
    exitCode: 1,
    commands: [],
    events: [],
  };
  write(join(out, "START.json"), report);
  try {
    assert.equal(process.version, "v22.19.0");
    assert.equal(process.argv.length, 2);
    assert.equal(manifest.status, "DEVELOPMENT");
    report.hashes = Object.fromEntries(
      [
        cli,
        presets,
        "native/target/release/audiolens-engine.exe",
        "native/target/release/audiolens-pipe-guard.node",
        "scripts/live/native-bridge.mjs",
        "scripts/live/native-ipc.mjs",
        "scripts/live/native-cli-check.mjs",
      ].map((name) => [name, hash(join(root, name))]),
    );
    report.step = "openNative";
    await collect(report);
    report.status = "PASS";
    report.exitCode = 0;
  } catch (error) {
    report.reason = [
      "DEVICE_LOST",
      "DEVICE_BUSY",
      "PERMISSION_DENIED",
      "TIMEOUT",
      "INCOMPLETE_SESSION",
      "CLI_FAILED",
    ].includes(error.message)
      ? error.message
      : error.code === "ENOENT"
        ? "MISSING_FILE"
        : "CHECK_FAILED";
    report.line = error.stack?.match(/native-cli-check\.mjs:(\d+):/)?.[1];
  }
  report.elapsedMonotonicMs = performance.now() - start;
  report.endedUtc = now();
  const file = report.exitCode ? "FAILED.json" : "result.json";
  write(join(out, file), report);
  print({
    status: report.status,
    step: report.step,
    reason: report.reason,
    line: report.line,
    evidence: `review/${out.split(/[\\/]/).at(-1)}/${file}`,
    sha256: hash(join(out, file)),
  });
  process.exitCode = report.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === script) await main();
