import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync, statfsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, read, root, safe, write } from "./io.mjs";
import { scan } from "./judges/t06-disk.mjs";
import { summarize } from "./judges/statistics.mjs";
import { collectResources } from "./resource-sampler.mjs";

// 与 Graph::output 的 CAP 分块一致；深度按块取最近秩，时长按该块覆盖的图帧加权。
const CAP = 2048;
const MAX_QUEUE_BLOCKS = 131072;

function inspectQueue({ queueBlocks, trace, capacity, highWater, frames }, rate) {
  assert.ok(
    Array.isArray(queueBlocks) && queueBlocks.length > 0 && queueBlocks.length <= MAX_QUEUE_BLOCKS,
    "缺少录音队列原始样本或超出采样上限",
  );
  assert.ok(Number.isSafeInteger(capacity));
  const depthsMs = [];
  const windows = [];
  let at = 0,
    previous = 0,
    peak = 0,
    peakFrame = 0,
    thresholdFrames = 0,
    thresholdBlocks = 0,
    window = null;
  for (const render of trace.render) {
    assert.ok(Number.isSafeInteger(render.frames));
    for (let offset = 0; offset < render.frames; offset += CAP) {
      const block = queueBlocks[depthsMs.length];
      assert.ok(block, "录音队列样本缺失");
      const { graphFrame, n, depth } = block;
      assert.equal(graphFrame, String(at));
      assert.equal(n, Math.min(CAP, render.frames - offset));
      assert.ok(
        Number.isSafeInteger(depth) && depth >= n && depth <= capacity && depth <= previous + n,
        "录音队列深度不可能由本次入队产生",
      );
      previous = depth;
      const ms = (depth * 1000) / rate;
      depthsMs.push(ms);
      if (depth > peak) {
        peak = depth;
        peakFrame = at;
      }
      if (depth * 1000 >= 250 * rate) {
        thresholdFrames += n;
        thresholdBlocks++;
        if (!window) {
          window = { startFrame: graphFrame, frames: 0, peakMs: ms, peakFrame: graphFrame };
          windows.push(window);
        }
        window.frames += n;
        if (ms > window.peakMs) {
          window.peakMs = ms;
          window.peakFrame = graphFrame;
        }
      } else window = null;
      at += n;
    }
  }
  assert.equal(depthsMs.length, queueBlocks.length);
  assert.equal(String(at), frames);
  assert.equal(peak, highWater, "队列峰值与原始样本不符");
  windows.sort((a, b) => b.peakMs - a.peakMs || b.frames - a.frames);
  return {
    depthMs: summarize(depthsMs),
    highWaterFrame: String(peakFrame),
    atLeast250Ms: {
      blocks: thresholdBlocks,
      frames: thresholdFrames,
      audioMs: (thresholdFrames * 1000) / rate,
      frameShare: thresholdFrames / at,
      windowCount: windows.length,
      worstWindows: windows.slice(0, 5).map((w) => ({ ...w, audioMs: (w.frames * 1000) / rate })),
    },
  };
}

export function inspectRender(data, seconds, requireQueue = false) {
  const { trace, capacity, highWater, frames, tones } = data;
  assert.equal(trace.source, "wasapi-silent-four-tone-fixture");
  assert.equal(trace.session.phase, "idle");
  assert.equal(trace.input, null);
  assert.deepEqual(trace.capture, []);
  assert.deepEqual(tones, [317, 613, 997, 1511]);
  assert.equal(trace.droppedEvents, 0);
  assert.equal(trace.error, null);
  const rate = trace.output.current.format.rate;
  assert.ok([44100, 48000, 96000].includes(rate));
  assert.ok(capacity >= rate * 2 && highWater > 0 && highWater <= capacity);
  const ratios = [];
  let at = 0,
    last = trace.start,
    position = 0;
  for (const block of trace.render) {
    assert.equal(block.flags, 2, "没有向驱动提交 SILENT");
    assert.equal(block.graphFrame, String(at));
    assert.ok(block.frames > 0 && block.frames + block.padding === trace.output.bufferFrames);
    assert.ok(
      block.enter >= last &&
        block.submitted >= block.enter &&
        block.leave >= block.submitted &&
        block.leave > block.enter,
    );
    assert.ok(block.devicePosition >= position);
    ratios.push(((block.leave - block.enter) * rate) / (trace.qpcHz * block.frames));
    last = block.leave;
    position = block.devicePosition;
    at += block.frames;
  }
  assert.ok(trace.qpcHz > 0 && last <= trace.end && trace.end - trace.start >= seconds * trace.qpcHz && position > 0);
  assert.equal(String(at), trace.frames);
  assert.equal(String(at), frames);
  assert.ok(at >= (seconds - 1) * rate);
  const metrics = {
    rate,
    frames,
    capacity,
    highWater,
    highWaterMs: (highWater * 1000) / rate,
    ratio: summarize(ratios),
  };
  if (requireQueue || "queueBlocks" in data) metrics.queue = inspectQueue(data, rate);
  return metrics;
}

// 以应用输入的连续时间线独立计算每一个样本。干轨、处理人声及双级前瞻后的混音分别核对。
export function inspectTracks(folder, rate, frames) {
  const take = read(safe(folder, "session.json"));
  assert.equal(take.format, "audiolens-native-pcm-v1");
  assert.equal(take.frames, frames);
  assert.equal(take.status, "complete");
  assert.equal(take.missingFrames, "0");
  assert.equal(take.rate, rate);
  assert.deepEqual(
    take.tracks.map((t) => t.id),
    ["raw1", "raw2", "raw3", "raw4", "voice", "mix"],
  );
  const scratch = Buffer.alloc(262144);
  const source = [317, 613, 997, 1511].map((hz) =>
    Float32Array.from({ length: rate }, (_, i) => 10 ** (-24 / 20) * Math.sin((2 * Math.PI * i * hz) / rate)),
  );
  const checks = [];
  for (const [i, t] of take.tracks.entries()) {
    assert.equal(t.frameCount, frames);
    assert.equal(t.latencyFrames, i === 5 ? 64 : 0);
    assert.deepEqual(t.journal, []);
    const pcm = createHash("sha256");
    let at = 0,
      max = 0;
    for (const [j, s] of t.segments.entries()) {
      const file = safe(folder, `tracks/${t.id}/${String(j).padStart(8, "0")}.wav`);
      assert.equal(s.committed, true);
      assert.equal(s.sessionFrame, String(at));
      assert.equal(s.frame, String(at));
      const n = Math.min(rate * 60, Number(frames) - at);
      assert.equal(s.n, n);
      const verified = scan(file, rate, BigInt(n), pcm, scratch);
      assert.equal(verified.sha256, s.sha256);
      assert.equal(verified.bytes, s.bytes);
      const bytes = readFileSync(file);
      for (let k = 44; k < bytes.length; k += 8, at++) {
        const pos = at - t.latencyFrames;
        const tick = pos % rate;
        let expected = 0;
        if (i < 5) expected = source[i % 4][tick];
        else if (pos >= 0) for (let ch = 0; ch < 4; ch++) expected = Math.fround(expected + source[ch][tick]);
        max = Math.max(max, Math.abs(bytes.readFloatLE(k) - expected), Math.abs(bytes.readFloatLE(k + 4) - expected));
      }
    }
    assert.equal(String(at), frames);
    assert.ok(max <= 1e-5, `${t.id} 样本偏差 ${max}`);
    checks.push({ id: t.id, frames, max, segments: t.segments.length, pcm: pcm.digest("hex") });
  }
  return checks;
}

async function run() {
  const { directory, manifest } = findLatestRun();
  assert.equal(process.version, "v22.19.0");
  assert.equal(manifest.candidateId, null);
  assert.equal(manifest.status, "DEVELOPMENT");
  const seconds = Number(process.argv[2]);
  assert.ok([10, 65].includes(seconds) && process.argv.length === 3);
  const out = mkdtempSync(safe(directory, "review/native-record-"));
  const exe = join(root, "native/target/release/audiolens-engine.exe");
  const start = performance.now();
  const result = {
    runId: manifest.runId,
    official: false,
    candidateId: null,
    seconds,
    startedUtc: now(),
    status: "FAIL",
    exitCode: 1,
    scope: "真实 WASAPI 回调与六轨磁盘写入，合成信号，物理静音。仅采样引擎进程，未测外部回录或完整 T11。",
    engine: hash(exe),
    script: hash(new URL(import.meta.url)),
    sampler: ["resource-sampler.mjs", "resource-sampler.ps1"].map((name) => ({
      name,
      sha256: hash(new URL(name, import.meta.url)),
    })),
  };
  write(join(out, "START.json"), result);
  try {
    const disk = statfsSync(out);
    assert.ok(disk.bavail * disk.bsize >= 1.5 * 6 * 8 * 96000 * seconds + 10 * 1024 ** 3, "磁盘余量不足");
    const traceFile = join(out, "driver.json");
    const fd = openSync(traceFile, "wx");
    let child;
    try {
      child = spawn(exe, ["record-fixture-silent", String(seconds)], {
        cwd: out,
        windowsHide: true,
        timeout: (seconds + 30) * 1000,
        stdio: ["ignore", fd, "pipe"],
      });
    } finally {
      closeSync(fd);
    }
    let stderr = "";
    child.stderr.on("data", (b) => {
      stderr = (stderr + b).slice(-512);
    });
    const closed = once(child, "close");
    const sampling = collectResources({
      mode: "diagnostic",
      rootPids: [child.pid],
      enginePid: child.pid,
      seconds: seconds - 5,
    })
      .then((data) => {
        write(join(out, "resources.json"), data);
        return { samples: data.samples.length, unmeasured: data.unmeasured };
      })
      .catch((error) => ({ error: error.message }));
    const [code] = await closed;
    result.resources = await sampling;
    result.driverHash = hash(traceFile);
    assert.equal(code, 0, `原生退出码 ${code} ${stderr}`);
    const data = read(traceFile);
    result.output = inspectRender(data, seconds, true);
    result.tracks = inspectTracks(join(out, "take-a1"), result.output.rate, result.output.frames);
    assert.equal(data.complete, true);
    assert.equal(result.resources.samples, seconds - 5, result.resources.error);
    assert.ok(result.output.ratio.max < 1, "出现回调截止期失约");
    result.status = "DIAGNOSTIC";
    result.exitCode = 0;
  } catch (error) {
    result.error = error.stack.slice(0, 1200);
  }
  result.elapsedMonotonicMs = performance.now() - start;
  result.endedUtc = now();
  write(join(out, "result.json"), result);
  print({ ...result, out });
  process.exitCode = result.exitCode;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run();
