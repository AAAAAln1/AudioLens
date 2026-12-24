import assert from "node:assert/strict";
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkTake } from "./archive-take.mjs";
import { findLatestRun } from "./candidate.mjs";
import { evidenceReader } from "./stage-links.mjs";
import { print, read, safe } from "./io.mjs";
import legacy from "../../config/live-legacy-dsp.json" with { type: "json" };

// 不信任浏览器摘要的 max 字段。从两份真实交错 PCM 直接分块重算。
export function replayDelta(a, b, frames) {
  assert.ok(Number.isSafeInteger(frames) && frames > 0 && frames <= (0xffffffff - 36) / 8);
  const handles = [];
  try {
    for (const path of [a, b]) {
      const stat = lstatSync(path, { bigint: true });
      assert.ok(stat.isFile());
      const fd = openSync(path, "r");
      handles.push({ fd, stat, buffer: Buffer.allocUnsafe(256 * 1024) });
      assert.equal(Number(stat.size), frames * 8 + 44, "重放长度不符");
    }
    const [sourceId, renderId] = handles.map(({ stat }) => [stat.dev, stat.ino]);
    assert.notDeepEqual(sourceId, renderId, "重放引用了源文件");
    const [{ buffer: ref }, { buffer: actual }] = handles;
    let max = 0;
    let worstFrame = 0;
    for (let offset = -44; offset < frames * 8; ) {
      const length = offset < 0 ? 44 : Math.min(ref.length, frames * 8 - offset);
      for (const { fd, buffer } of handles) {
        let read = 0;
        while (read < length) {
          const n = readSync(fd, buffer, read, length - read, null);
          assert.ok(n > 0, "重放文件意外截断");
          read += n;
        }
      }
      if (offset < 0) assert.ok(ref.subarray(0, 44).equals(actual.subarray(0, 44)), "重放格式发生变化");
      else
        for (let i = 0; i < length; i += 4) {
          const delta = Math.abs(ref.readFloatLE(i) - actual.readFloatLE(i));
          if (!Number.isFinite(delta)) throw Error("重放含非有限样本");
          if (delta > max) {
            worstFrame = Math.floor((offset + i) / 8);
            max = delta;
          }
        }
      offset += length;
    }
    for (const { fd, stat } of handles) {
      const after = fstatSync(fd, { bigint: true });
      for (const key of ["size", "dev", "ino", "mtimeNs", "ctimeNs"]) assert.equal(stat[key], after[key]);
    }
    return { max, worstFrame };
  } finally {
    for (const { fd } of handles) closeSync(fd);
  }
}

export function recheckTake(root) {
  const file = (name) => safe(root, name);
  const archive = read(file("archive.json"));
  const capture = read(file("first-tap.json"));
  const { id } = archive;
  assert.match(id, /^take-[0-9a-f-]{1,64}$/);
  assert.equal(capture.source, "AudioWorklet.inputs");
  assert.equal(capture.instrumented, true);
  assert.ok([1, 4].includes(capture.raw.length));
  const dir = file(id);
  const measure = evidenceReader(dir);
  const names = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory());
  assert.equal(names.length, archive.files.length);
  assert.equal(new Set(archive.files.map((f) => f.path.toLowerCase())).size, names.length);
  for (const original of archive.files) assert.deepEqual(measure(original.path), original);
  const session = read(file(`${id}/session.json`));
  const t = checkTake(
    root,
    id,
    capture.raw.length === 4 ? 15 : 1,
    [{ rate: capture.rate, frames: capture.frames }],
    session.dspHash === legacy.sha256,
  );
  assert.equal(t.firstTapVerified, true);
  assert.deepEqual(t, read(file("project.json")), "独立复算与归档时的工程结果不同");
  const dry = t.tracks.filter((track) => track.id.startsWith("raw"));
  assert.deepEqual(
    capture.raw,
    dry.map((tr) => ({ name: tr.id + ".f32le", bytes: Number(t.actualFrames) * 8, sha256: tr.pcmSha256 })),
  );
  const events = session.events.filter((e) => ["record", "pause", "stop"].includes(e.kind));
  assert.deepEqual(
    events.map((e) => e.kind),
    ["record", "pause", "record", "stop"],
  );
  assert.deepEqual(
    capture.spans.flatMap(({ start, end }) => [String(start), String(end)]),
    events.map((e) => e.frame),
    "独立取点与工程录制区间不一致",
  );
  const replay = [];
  for (const [tap, name] of [
    [4, "voice"],
    [5, "mix"],
  ]) {
    const baseline = file(`exports/${id}-${name}-001.wav`);
    const frames = Number(t.actualFrames);
    const unchanged = replayDelta(baseline, file(`render-${tap}-all.wav`), frames);
    const edited = replayDelta(baseline, file(`render-${tap}-omit.wav`), frames);
    assert.ok(unchanged.max <= 1e-5 && edited.max > 1e-5, "重放采样误差或禁用自动化验证失败");
    replay.push({ name, unchanged, edited });
  }
  return {
    id,
    rate: t.rate,
    frames: t.actualFrames,
    dry: dry.length,
    exports: t.exports.length,
    files: names.length,
    firstTapVerified: true,
    replay,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.version, "v22.19.0");
    const run = findLatestRun();
    assert.equal(run.manifest.status, "DEVELOPMENT");
    const args = process.argv.slice(2);
    assert.ok(args.length > 0 && new Set(args).size === args.length);
    for (const name of args) {
      assert.match(name, /^(chrome|msedge|chromium)-[a-zA-Z0-9_-]{6}$/);
      const project = recheckTake(safe(run.directory, `review/${name}`));
      print({ runId: run.manifest.runId, name, official: false, status: "DIAGNOSTIC", project });
    }
  } catch (error) {
    print({ official: false, status: "INVALID_EVIDENCE", reason: error.message.slice(0, 400) });
    process.exitCode = 3;
  }
}
