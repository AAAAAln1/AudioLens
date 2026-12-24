import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha } from "../../scripts/live/io.mjs";
import { inspectMediaAlignment, pcm } from "../../scripts/live/judges/native-media-alignment.mjs";
import { inspect, wav } from "../../scripts/live/native-media-browser-check.mjs";

const at = (i) => String(2n ** 54n + BigInt(i));

function wave(n, float) {
  const stride = float ? 8 : 4;
  const bytes = Buffer.alloc(44 + n * stride);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(float ? 3 : 1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(48000, 24);
  bytes.writeUInt32LE(48000 * stride, 28);
  bytes.writeUInt16LE(stride, 32);
  bytes.writeUInt16LE(stride * 4, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(n * stride, 40);
  return bytes;
}

function shortSource() {
  const bytes = wave(32, false);
  for (let i = 0; i < 64; i++) bytes.writeInt16LE(i * 37 - 500, 44 + 2 * i);
  // 奇数长度块内嵌伪标记，另在 PCM 之后保留元数据。
  const padded = Buffer.concat([
    bytes.subarray(0, 36),
    Buffer.from("JUNK\x05\0\0\0data!\0"),
    bytes.subarray(36),
    Buffer.from("LIST\0\0\0\0"),
  ]);
  padded.writeUInt32LE(padded.length - 8, 4);
  return padded;
}

test("RIFF 只读取真实 data，拒绝重复数据块和缺失填充", () => {
  const source = shortSource();
  assert.deepEqual(pcm(source, false), source.subarray(58, -8));
  const duplicate = Buffer.from(source);
  duplicate.write("data", duplicate.length - 8);
  assert.throws(() => pcm(duplicate, false), /数据块/);
  const truncated = Buffer.concat([source, Buffer.from("JUNK\x01\0\0\0x")]);
  truncated.writeUInt32LE(truncated.length - 8, 4);
  assert.throws(() => pcm(truncated, false), /越界/);
});

// 每个反例都重新计算磁盘摘要，确保拒绝原因来自时钟或样本判定。
function fixture(t, { real = false, count, shift = 0, edit = () => {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), "media-loop-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const recordDir = join(base, "takes");
  const takeId = "take-06";
  const dir = join(recordDir, takeId);
  const source = real ? readFileSync(wav) : shortSource();
  const path = real ? wav : join(base, "source.wav");
  if (!real) writeFileSync(path, source);
  const samples = real ? pcm(source, false) : source.subarray(58, -8);
  const period = real ? 480000 : 32;
  assert.equal(samples.length, period * 4);
  const n = count ?? period + (real ? 2400 : 8);
  const frames = String(n);
  const block = real ? 480 : 8;
  const origin = real ? 456000 : 28;
  const first = period - 3;
  const play = {
    button: "play",
    version: 12,
    source: "file",
    state: "playing",
    loop: true,
    position: String(origin),
    appliedFrame: at(origin - period - first),
    duration: String(period),
    outputSuppressed: true,
    error: null,
    underruns: 0,
  };
  const graph = {
    mode: "playback",
    input: null,
    epoch: 1,
    raw1: "decoded-stereo-graph-rate-before-effects",
    playback: { ...play, position: String(first - 1) },
  };
  const row = (kind, i, data = null) => ({ kind, frame: at(i), sessionFrame: String(i), data });
  const rows = [row("record", 0), row("graph", 0, graph)];
  for (let i = 0; i < n; i += block) {
    if (i === block) rows.push(row("patch", i, { "input.gainDb": -6 }));
    rows.push(
      row("clock", i, {
        playbackVersion: 12,
        state: "playing",
        position: String((first + i) % period),
        cycle: String(1 + Math.floor((first + i) / period)),
        loop: true,
      }),
    );
  }
  rows.push(row("stop", n));
  const raw = wave(n, true);
  for (let i = 0; i < n; i++) {
    const pos = (first + i + shift) % period;
    for (const c of [0, 1]) raw.writeFloatLE(samples.readInt16LE(pos * 4 + c * 2) / 32768, 44 + 8 * i + 4 * c);
  }
  edit({ rows, play, raw });
  const silent = wave(n, true);
  const wet = wave(n, true);
  for (let i = 0; i < Math.min(n, 128); i++) wet.writeFloatLE(0.25, 44 + i * 8);
  const tracks = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"].map((id, tap) => {
    const bytes = tap === 0 ? raw : tap < 4 ? silent : wet;
    const folder = join(dir, "tracks", id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "00000000.wav"), bytes);
    const segment = {
      index: 0,
      frame: at(0),
      sessionFrame: "0",
      n,
      bytes: bytes.length,
      committed: true,
      sha256: sha(bytes),
    };
    return {
      id,
      tap,
      channelMap: ["L", "R"],
      sampleRate: 48000,
      epoch: 1,
      latencyFrames: 0,
      startFrame: at(0),
      frameCount: frames,
      segments: [segment],
      journal: [],
    };
  });
  function log(name, text) {
    writeFileSync(join(dir, name), text);
    return { bytes: Buffer.byteLength(text), sha256: sha(text) };
  }
  const take = {
    format: "audiolens-native-pcm-v1",
    replayable: false,
    id: takeId,
    rate: 48000,
    epoch: 1,
    status: "complete",
    failure: null,
    frames,
    sourceEnd: at(n),
    missingFrames: "0",
    tracks,
    events: log("events.ndjson", rows.map((r) => JSON.stringify(r) + "\n").join("")),
    markers: log("markers.ndjson", ""),
  };
  const index = JSON.stringify({ ...take, indexSha256: sha(JSON.stringify(take)) });
  for (const name of ["session.json", "recovery.json"]) writeFileSync(join(dir, name), index);
  const sums = tracks.map(({ id, segments }) => ({ id, sha256: segments.map((s) => s.sha256) }));
  writeFileSync(join(dir, "checksums.json"), JSON.stringify(sums));
  const evidence = {
    takeId,
    source: "file",
    epoch: 1,
    rate: 48000,
    start: at(0),
    patch: at(block),
    stop: at(n),
    frames,
    gain: -6,
  };
  const report = { takes: [], transport: [play], wavSha256: sha(source) };
  return {
    align: () => inspectMediaAlignment(dir, path, play),
    inspect: () => inspect(recordDir, [evidence], report),
    report,
  };
}

test("实际夹具从第 479997 帧开始，完整复核保存的六轨、回执和两次回绕", (t) => {
  const run = fixture(t, { real: true });
  run.inspect();
  const { loopCheck, loopClock, alignment, takes } = run.report;
  assert.deepEqual(loopCheck, { startFrameInSource: "479997", maxAbsError: 0 });
  assert.deepEqual(loopClock, { clockEvents: 1005, cycles: ["1", "2", "3"] });
  assert.equal(alignment.loops, "2");
  assert.equal(alignment.coveredFrames, "482400");
  assert.equal(alignment.raw1PcmSha256, takes[0].tracks[0].pcm);
});

test("定位后已绕过一圈，首块内再次回绕", (t) => {
  const result = fixture(t).align();
  assert.equal(result.startFrameInSource, "29");
  assert.equal(result.maxAbs, 0);
  assert.deepEqual(result.cycles, ["1", "2"]);
});

for (const [name, options, reason] of [
  ["干轨偏移 11 帧", { shift: 11 }, /样本不符/],
  ["回绕首帧右声道损坏", { edit: ({ raw }) => raw.writeFloatLE(1, 44 + 3 * 8 + 4) }, /会话帧 3，声道 1/],
  ["只有一个周期", { count: 32 }, /超过一个周期/],
  ["仅停止端点触及边界", { count: 3 }, /超过一个周期/],
  ["超过一周期但只有一个块首时钟", { edit: ({ rows }) => rows.splice(4, rows.length - 5) }, /未跨循环/],
  ["缺首时钟", { edit: ({ rows }) => rows.splice(2, 1) }, /缺少媒体时钟/],
  ["缺周期字段", { edit: ({ rows }) => delete rows[2].data.cycle }, /时钟字段/],
  ["回绕时周期未增加", { edit: ({ rows }) => (rows[4].data.cycle = "1") }, /不连续/],
  [
    "所有周期整体偏移",
    {
      edit: ({ rows }) => {
        for (const r of rows) if (r.kind === "clock") r.data.cycle = String(Number(r.data.cycle) + 1);
      },
    },
    /播放回执/,
  ],
  ["回执与时钟相差 11 帧", { edit: ({ play }) => (play.position = "17") }, /播放回执/],
])
  test(`拒绝${name}`, (t) => assert.throws(fixture(t, options).align, reason));
