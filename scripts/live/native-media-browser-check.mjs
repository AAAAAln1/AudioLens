import assert from "node:assert/strict";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { hash, read, root, safe, sha } from "./io.mjs";
import { inventory, metadata } from "./judges/t06-disk.mjs";
import { inspectMediaAlignment, pcm } from "./judges/native-media-alignment.mjs";
import { inspectNativeTake } from "./judges/t06-native.mjs";

export const wav = safe(root, "tests/fixtures/input/clicks-regular.wav");
export const id = (page, name) => page.getByTestId(name);

// 仅消费当前页面本次操作的可见核对码，不读取授权响应体，也不保留核对码。
export function fixture(report, recordDir) {
  let pending;
  async function match(action, code, signal) {
    const ticket = pending;
    pending = undefined;
    if (!ticket || ticket.action !== action || signal.aborted || !/^[A-F0-9]{8}$/.test(code)) return false;
    const { page, origin } = ticket;
    const control = action === "authorize";
    const label = id(page, control ? "native-challenge" : "native-record-challenge");
    await label.waitFor({ state: "visible", timeout: 3000 });
    if ((await label.innerText()) !== (control ? code : `RECORD ${code}`)) return false;
    if (signal.aborted || !ticket.live || page.url() !== origin + "/" || report.mediaRequests) return false;
    ticket.matched = true;
    report.approvals.push(action);
    return true;
  }
  return {
    approve: (code, signal, recovering) => !recovering && match("authorize", code, signal),
    approveRecording: ({ action, mode, source, dir, challenge }, signal) =>
      action === "startRecording" &&
      source === "web" &&
      mode === "playback" &&
      dir === recordDir &&
      match(action, challenge, signal),
    async click(page, origin, action, run) {
      await expect(id(page, action === "authorize" ? "native-challenge" : "native-record-challenge")).toHaveCount(0);
      const ticket = { action, page, origin, live: true, matched: false };
      pending = ticket;
      try {
        const response = await run();
        assert.ok(ticket.matched);
        return response;
      } finally {
        ticket.live = false;
        pending = undefined;
      }
    },
  };
}

export async function guard(context, origin, report) {
  context.setDefaultTimeout(15000);
  context.on("weberror", () => report.errors.push("page"));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin && !url.search && !url.username && !url.password) return route.continue();
    report.errors.push("unexpected-request");
    return route.abort();
  });
  const events = origin.replace("http:", "ws:") + "/api/live/v1/events";
  await context.routeWebSocket(
    (url) => url.href !== events,
    (socket) => {
      report.errors.push("unexpected-socket");
      return socket.close();
    },
  );
  // 即使产品回归也不把调用转给浏览器设备。任何尝试均记为失败。
  await context.exposeFunction("observeMediaRequest", () => {
    report.mediaRequests++;
  });
  await context.addInitScript(() => {
    for (const [target, keys] of [
      [navigator.mediaDevices, ["getUserMedia", "getDisplayMedia"]],
      [navigator, ["getUserMedia", "webkitGetUserMedia"]],
    ]) {
      for (const key of keys) {
        if (typeof target?.[key] !== "function") continue;
        Object.defineProperty(target, key, {
          value() {
            void window.observeMediaRequest();
            throw new DOMException("Blocked", "NotAllowedError");
          },
        });
      }
    }
    window.mediaGuardReady = true;
  });
}

// inspectNativeTake 已检查各段头、长度、散列和时间线。另读样本以排除全零、非有限数和微小底噪。
function levels(dir, track) {
  let peak = 0,
    energy = 0,
    samples = 0,
    audible = 0;
  for (let i = 0; i < track.segments; i++) {
    const bytes = metadata(join(dir, "tracks", track.id, `${String(i).padStart(8, "0")}.wav`));
    const data = pcm(bytes, true, track.rate);
    for (let offset = 0; offset < data.length; offset += 4) {
      const value = Math.abs(data.readFloatLE(offset));
      assert.ok(Number.isFinite(value));
      peak = Math.max(peak, value);
      energy += value * value;
      samples++;
      if (value > 1e-5) audible++;
    }
  }
  assert.equal(samples, Number(track.frames) * 2);
  return { ...track, peak, rms: Math.sqrt(energy / samples), samplesAboveThreshold: audible };
}

export function inspect(recordDir, evidence, report) {
  inventory(
    recordDir,
    evidence.map((item) => item.takeId),
  );
  for (const { source, takeId, epoch, rate, start, patch, stop, frames, gain } of evidence) {
    report.step = `disk-${source}`;
    const dir = safe(recordDir, takeId);
    const take = inspectNativeTake(dir);
    assert.equal(take.format, "audiolens-native-pcm-v1");
    assert.equal(take.rate, rate);
    assert.equal(take.frames, frames);
    assert.equal(BigInt(stop) - BigInt(start), BigInt(frames));
    const index = join(dir, "session.json");
    assert.equal(read(index).epoch, epoch);
    const log = metadata(join(dir, "events.ndjson")).toString("utf8");
    assert.doesNotMatch(log, /bearer |"(?:token|authorization|challenge|path)"|[a-z]:[\\/]|classroom\.wav/i);
    const rows = log.trim().split("\n").map(JSON.parse);
    const graph = rows.find((row) => row.kind === "graph").data;
    assert.equal(graph.mode, "playback");
    assert.equal(graph.input, null);
    assert.equal(graph.playback.source, source);
    assert.equal(graph.playback.outputSuppressed, true);
    assert.equal(graph.playback.state, "playing");
    const events = rows.filter((row) => !["graph", "clock"].includes(row.kind));
    assert.deepEqual(
      events.map((row) => row.kind),
      ["record", "patch", "stop"],
    );
    assert.deepEqual(
      events.map((row) => row.frame),
      [start, patch, stop],
    );
    assert.deepEqual(
      events.map((row) => row.sessionFrame),
      ["0", String(BigInt(patch) - BigInt(start)), frames],
    );
    const data = events[1].data;
    assert.equal((data.effectiveValues ?? data.patch ?? data.values ?? data)["input.gainDb"], gain);
    const tracks = take.tracks.map((track) => levels(dir, track));
    const nonSilent = tracks.filter((t) => t.rms > 1e-5 && t.samplesAboveThreshold >= 128).map((t) => t.id);
    const saved = { source, ...take, tracks, nonSilent, eventsSha256: sha(log), sessionSha256: hash(index) };
    report.takes.push(saved);
    assert.deepEqual(nonSilent, ["raw1", "voice", "mix"]);
    for (const track of tracks.slice(1, 4)) assert.equal(track.peak, 0);
    assert.notEqual(tracks[0].pcm, tracks[4].pcm);
    if (source === "file") {
      assert.equal(graph.playback.loop, true);
      assert.equal(graph.playback.duration, "480000");
      const play = report.transport.at(-1);
      assert.equal(play?.button, "play");
      assert.equal(play.position, "456000");
      const alignment = inspectMediaAlignment(dir, wav, play);
      assert.equal(alignment.sourceSha256, report.wavSha256);
      assert.equal(alignment.raw1PcmSha256, tracks[0].pcm);
      assert.equal(alignment.eventsSha256, saved.eventsSha256);
      assert.equal(alignment.sessionSha256, saved.sessionSha256);
      assert.equal(alignment.startFrame, start);
      assert.equal(alignment.endFrame, stop);
      assert.equal(alignment.coveredFrames, frames);
      assert.equal(alignment.maxAbs, 0, "逐样本比较存在偏差");
      report.loopCheck = { startFrameInSource: alignment.startFrameInSource, maxAbsError: alignment.maxAbs };
      report.loopClock = { clockEvents: alignment.blocks, cycles: alignment.cycles };
      report.alignment = alignment;
    }
  }
}
