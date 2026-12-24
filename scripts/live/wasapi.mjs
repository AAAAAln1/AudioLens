import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import assert from "node:assert/strict";
import path from "node:path";
import { hash, now, write } from "./io.mjs";
import { recomputeT01, summarize } from "./judges/index.mjs";

/** 只验证实际静音输出回调。没有采集、外部同步录回、ETW 或分配采样时不产生 S 格。 */
export function analyzeSilence(trace) {
  const { qpcHz, render, output, start, end } = trace;
  const rate = output.current.format.rate;
  assert.equal(trace.source, "wasapi-output-silence");
  assert.equal(trace.error, null);
  assert.equal(trace.input, null);
  assert.deepEqual(trace.capture, []);
  assert.equal(trace.session.phase, "idle");
  assert.ok([44100, 48000, 96000].includes(rate));
  assert.ok(
    [start, end, qpcHz, output.clockHz, output.bufferFrames, output.current.frames].every(
      (x) => Number.isSafeInteger(x) && x > 0,
    ),
  );
  assert.ok(end > start && render.length > 0);
  const ticks = (v) => Math.round(((v - start) * 1e9) / qpcHz);
  let frame = 0n,
    last = start,
    device = 0,
    lastDeviceTime = 0;
  const submit = [],
    slack = [];
  const samples = render.map((s, i) => {
    assert.ok(
      [s.enter, s.leave, s.submitted, s.frames, s.padding, s.devicePosition, s.deviceTime100ns].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ),
      `回调 ${i} 数据不全`,
    );
    assert.ok(
      last <= s.enter && s.enter <= s.submitted && s.submitted <= s.leave && s.leave <= end,
      `回调 ${i} 时序不符`,
    );
    assert.equal(s.graphFrame, String(frame), `回调 ${i} 帧不连续`);
    assert.equal(s.flags, 2, "静音标志丢失");
    assert.equal(s.frames + s.padding, output.bufferFrames);
    assert.ok(s.devicePosition >= device && s.deviceTime100ns >= lastDeviceTime, "驱动位置或时钟倒退");
    device = s.devicePosition;
    lastDeviceTime = s.deviceTime100ns;
    frame += BigInt(s.frames);
    last = s.leave;
    const submission = ((s.submitted - s.enter) * 1000) / qpcHz;
    submit.push(submission);
    slack.push((s.padding * 1000) / rate - submission);
    return {
      startMonotonicNs: ticks(s.enter),
      endMonotonicNs: ticks(s.leave),
      frameCount: s.frames,
      sampleRateHz: rate,
    };
  });
  assert.equal(String(frame), trace.frames);
  if (render.length > 1) assert.ok(device > render[0].devicePosition, "驱动位置未推进");
  const faults = { lostTraceEvents: trace.droppedEvents };
  for (const key of ["underflows", "overflows", "invalidSamples", "inputFrames"]) faults[key] = trace.counters[key];
  for (const value of Object.values(faults)) assert.ok(Number.isSafeInteger(value) && value >= 0);
  const ratios = recomputeT01({
    profile: "P0",
    samples,
    discontinuities: Object.entries(faults).filter(([, count]) => count),
  });
  const minimumSlackMs = slack.reduce((a, b) => Math.min(a, b));
  return {
    scope: "wasapi-output-silence",
    eligibleForMatrix: false,
    rate,
    frames: String(frame),
    faults,
    periodMs: (output.current.frames * 1000) / rate,
    elapsedMs: ticks(end) / 1e6,
    ratio: ratios.statistics,
    submitMs: summarize(submit),
    minimumSlackMs,
    withinCallbackBudget: ratios.pass && minimumSlackMs > 0,
  };
}

/** 用调用进程私有标准流发送真实命令，原生端不打开麦克风且始终向驱动提交 SILENT。 */
export async function controlDiagnostic(exe, output, count = 64) {
  assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 10000);
  const seconds = Math.max(3, Math.ceil(count * 0.025) + 1);
  const startedUtc = now(),
    start = process.hrtime.bigint();
  const args = ["control-silence", String(seconds)];
  const child = spawn(exe, args, { windowsHide: true, timeout: 1000 * (seconds + 10) });
  const done = once(child, "close").catch((e) => [null, e.message]);
  let stderr = "",
    failure,
    trace;
  const log = [],
    applied = [];
  child.stderr.on("data", (b) => {
    stderr += b.toString("utf8");
  });
  child.stdin.on("error", (error) => {
    failure = error;
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const stamp = () => Number(process.hrtime.bigint() - start);
  const send = (request) => {
    log.push({ sentNs: stamp(), request });
    child.stdin.write(JSON.stringify(request) + "\n");
  };
  const get = async () => {
    const line = await lines.next();
    assert.ok(!line.done, "回执流提前结束");
    const message = JSON.parse(line.value);
    if (message.source) trace = message;
    else log.push({ receivedNs: stamp(), message });
    return message;
  };
  try {
    const ready = await get();
    assert.equal(ready.status, "ready");
    const edit = (param, value) => ({ channelId: ready.channelId, param, value });
    const command = (revision, edits) => ({
      version: 1,
      operation: "applyTransaction",
      sessionId: ready.sessionId,
      epoch: ready.epoch,
      requestId: `silence-${revision}`,
      baseRevision: revision,
      args: { edits },
    });
    for (const [request, reason] of [
      [command(0, [edit("input.gainDb", 2), edit("pan", 1.1)]), "INVALID_PARAM"],
      [command(1, [edit("level", -4)]), "REVISION_CONFLICT"],
      [command(0, [edit("duck", 1)]), "UNSUPPORTED"],
    ]) {
      send(request);
      assert.deepEqual(await get(), { status: "rejected", reasonCode: reason, revision: 0 });
    }
    for (let i = 0; i < count; i++) {
      const edits = [edit("input.gainDb", i % 2 ? -6 : -3), edit("speech", i % 3), edit("compOn", i % 2)];
      const request = command(i, edits);
      send(request);
      const ack = await get();
      const effectiveValues = Object.fromEntries(edits.map(({ param, value }) => [param, value]));
      const id = { requestId: request.requestId, epoch: ready.epoch, effectiveValues };
      assert.deepEqual(ack, { ...id, status: "accepted", baseRevision: i });
      const receipt = await get();
      assert.match(receipt.appliedFrame, /^(0|[1-9]\d*)$/);
      assert.deepEqual(receipt, { ...id, status: "applied", revision: i + 1, appliedFrame: receipt.appliedFrame });
      if (i) assert.ok(BigInt(receipt.appliedFrame) > BigInt(applied.at(-1)));
      applied.push(receipt.appliedFrame);
      if (i === 0) {
        send(request);
        assert.deepEqual(await get(), receipt);
        send(command(0, [edit("pan", 0.1)]));
        assert.deepEqual(await get(), { status: "rejected", reasonCode: "INVALID_PARAM", revision: 1 });
      }
    }
    await get();
    assert.ok(trace, "缺少最终驱动记录");
    assert.equal((await lines.next()).done, true);
  } catch (error) {
    failure = error;
  }
  child.stdin.end();
  const [exitCode, signal] = await done;
  write(path.join(output, "control.json"), {
    startedUtc,
    elapsedNs: stamp(),
    sha256: hash(exe),
    args,
    exitCode,
    signal,
    stderr,
    log,
  });
  if (trace) write(path.join(output, "driver.json"), trace);
  if (failure) throw failure;
  assert.equal(exitCode, 0, stderr);
  const frames = new Set(trace.render.map((s) => s.graphFrame));
  for (const f of applied) assert.ok(frames.has(f), `回执 ${f} 没有驱动帧`);
  return { ...analyzeSilence(trace), applied: applied.length, firstFrame: applied[0], lastFrame: applied.at(-1) };
}
