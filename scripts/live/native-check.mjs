import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, root, safe, write } from "./io.mjs";
import { openNative } from "./native-bridge.mjs";

if (process.version !== "v22.19.0" || process.argv.slice(2).join(" ") !== "--silence")
  throw Error("仅支持固定 Node 22.19.0 的 --silence 开发诊断");
const { manifest, directory } = findLatestRun();
assert.equal(manifest.status, "DEVELOPMENT");
assert.equal(manifest.candidateId, null);
const out = mkdtempSync(safe(directory, "review/resident-"));
const start = performance.now();
const log = [];
const meta = {
  runId: manifest.runId,
  candidateId: null,
  official: false,
  source: "wasapi-output-silence",
  scope: "N 本机静音进程控制与重启，不测输入、物理延迟或可闻包络",
  startedUtc: now(),
  hashes: Object.fromEntries(
    [
      "native/target/release/audiolens-engine.exe",
      "scripts/live/native-bridge.mjs",
      "scripts/live/native-check.mjs",
    ].map((name) => [name, hash(join(root, name))]),
  ),
};
write(join(out, "START.json"), meta);
const record = (kind, data) => log.push({ kind, elapsedMs: performance.now() - start, data });
const result = { ...meta, status: "FAIL", exitCode: 1, conflicts: 0, duplicateStarts: 0, applied: 0 };
function next(engine, after) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(Error("未收到生效事件")), 3000);
  const cancel = engine.subscribe(after, (event) => resolve(event));
  return promise.finally(() => {
    clearTimeout(timer);
    cancel();
  });
}
async function verify() {
  const engine = await openNative();
  try {
    const initial = engine.snapshot();
    const { sessionId, epoch, rate, periodFrames, bufferFrames, frame, callbacks } = initial;
    Object.assign(result, { pid: engine.pid, rate, periodFrames, bufferFrames, frame, callbacks });
    assert.ok(BigInt(frame) > 0n && callbacks > 0);
    assert.equal(initial.mode, "silence");
    assert.equal(initial.inputId, null);
    assert.equal(initial.recording, "off");
    const endpoints = await engine.devices();
    assert.ok(endpoints.some((d) => d.id === initial.outputId && d.kind === "audiooutput"));
    assert.ok(endpoints.every((d) => d.label === "" && /^[a-f0-9]{64}$/.test(d.id)));
    result.devices = endpoints.length;
    assert.equal(engine.capabilities()["input.gainDb"].supported, true);
    const edit = (revision, suffix, value) => ({
      version: 1,
      requestId: `req_${revision}_${suffix}`,
      sessionId,
      epoch,
      baseRevision: revision,
      operation: "applyTransaction",
      args: { edits: [{ channelId: "main", param: "input.gainDb", value }] },
    });
    const invalid = [
      { invalid: true },
      { ...edit(0, "bad", 0), version: 99 },
      edit(0, "range", 25),
      { ...edit(0, "id", 0), requestId: " " },
    ];
    for (const cmd of invalid) {
      const response = await engine.command(cmd);
      assert.equal(response.reasonCode, "INVALID_PARAM");
      record("rejected", response);
    }
    await assert.rejects(engine.command({ args: { items: [{ x: [1] }] } }), /INVALID_PARAM/);
    assert.deepEqual(engine.snapshot().params, initial.params);
    for (let i = 0; i < 20; i++) {
      await assert.rejects(async () => {
        const extra = await openNative();
        await extra.close();
      }, /DEVICE_BUSY/);
      result.duplicateStarts++;
      record("singleInstance", { index: i, pid: engine.pid, reason: "DEVICE_BUSY", frame: engine.snapshot().frame });
    }
    let lastFrame = -1n;
    const events = [];
    const unsubscribe = engine.subscribe(1, (event) => events.push(event));
    for (let i = 0; i < 100; i++) {
      const before = engine.snapshot();
      assert.equal(before.revision, i);
      const first = edit(i, "a", i % 2 ? -1 : -3),
        second = edit(i, "b", -6);
      const [a, b] = await Promise.all([engine.command(first), engine.command(second)]);
      assert.equal(a.status, "accepted");
      assert.equal(b.reasonCode, "REVISION_CONFLICT");
      result.conflicts++;
      const event = await next(engine, before.sequence);
      const receipt = event.payload;
      assert.equal(event.kind, "applied");
      assert.equal(receipt.requestId, first.requestId);
      assert.equal(receipt.revision, i + 1);
      assert.equal(event.frame, receipt.appliedFrame);
      assert.ok(BigInt(event.frame) > lastFrame);
      lastFrame = BigInt(event.frame);
      assert.equal(receipt.effectiveValues["input.gainDb"], first.args.edits[0].value);
      assert.deepEqual(await engine.command(first), receipt);
      assert.equal((await engine.command({ ...second, requestId: first.requestId })).reasonCode, "INVALID_PARAM");
      assert.equal(events.length, i + 1);
      assert.equal(engine.snapshot().sequence, before.sequence + 1);
      record("transaction", { a, b, event });
      result.applied++;
    }
    unsubscribe();
    const replay = [];
    engine.subscribe(96, (e) => replay.push(e))();
    assert.deepEqual(replay, events.slice(-5));
    const batch = (suffix, patch) => ({
      ...edit(100, suffix, 0),
      args: { edits: Object.entries(patch).map(([param, value]) => ({ channelId: "main", param, value })) },
    });
    const invalidRoute = await engine.command(batch("cycle", { side: 1, duck: 1 }));
    assert.equal(invalidRoute.reasonCode, "ROUTE_CYCLE");
    assert.equal(engine.snapshot().revision, 100);
    const patch = { send0: 42, send1: 53, send2: 64, pre: 1, solo: 1, side: 1, duck: 0, auto: 1 };
    for (const key of Object.keys(patch)) assert.equal(engine.capabilities()[key].supported, true);
    const tx = batch("matrix", patch);
    const after = engine.snapshot().sequence;
    assert.equal((await engine.command(tx)).status, "accepted");
    const matrix = await next(engine, after);
    assert.equal(matrix.kind, "applied");
    assert.equal(matrix.revision, 101);
    assert.ok(BigInt(matrix.frame) > lastFrame);
    assert.deepEqual(matrix.payload.effectiveValues, patch);
    assert.deepEqual(await engine.command(tx), matrix.payload);
    record("matrix", { invalidRoute, matrix });
    result.matrixFrame = matrix.frame;
    lastFrame = BigInt(matrix.frame);
    const mute = await engine.emergency();
    assert.equal(mute.emergency, true);
    assert.ok(BigInt(mute.appliedFrame) >= lastFrame);
    assert.deepEqual(await engine.emergency(), mute);
    assert.equal(engine.snapshot().sequence, 103);
    assert.ok(engine.snapshot().emergency);
    result.emergencyFrame = mute.appliedFrame;
  } finally {
    result.closed = await engine.close();
    assert.equal(result.closed.exitCode, 0);
    assert.equal(result.closed.state, "idle");
    assert.equal(engine.snapshot().state, "idle");
    assert.deepEqual(await engine.close(), result.closed);
  }
  const again = await openNative();
  try {
    result.secondPid = again.pid;
    assert.equal(again.snapshot().revision, 0);
    assert.equal(again.snapshot().emergency, false);
  } finally {
    result.restarted = await again.close();
    assert.equal(result.restarted.state, "idle");
    assert.equal(result.restarted.exitCode, 0);
  }
}
try {
  await verify();
  result.status = "DIAGNOSTIC";
  result.exitCode = 0;
} catch (error) {
  result.error = error.stack;
} finally {
  write(join(out, "events.json"), log);
  Object.assign(result, {
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - start,
    eventsHash: hash(join(out, "events.json")),
  });
  write(join(out, "result.json"), result);
  print({ ...result, out });
  process.exitCode = result.exitCode;
}
