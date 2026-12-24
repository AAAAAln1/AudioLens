import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectMediaAlignment } from "../../../scripts/live/judges/native-media-alignment.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const at = (i) => String(2n ** 53n + BigInt(i));
const values = [-32768, 32767, -13, 57, 201, -203, 897, -1];

function wav(n, float) {
  const stride = float ? 8 : 4;
  const bytes = Buffer.alloc((float ? 44 : 54) + n * stride);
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
  if (!float) {
    bytes.write("JUNK", 36);
    bytes.writeUInt32LE(1, 40);
    values.forEach((v, i) => bytes.writeInt16LE(v, 54 + 2 * i));
  }
  bytes.write("data", float ? 36 : 46);
  bytes.writeUInt32LE(n * stride, float ? 40 : 50);
  return bytes;
}

function event(kind, i, data = null) {
  return { kind, frame: at(i), sessionFrame: String(i - (i >= 9 ? 3 : 0)), data };
}

function clock(i, playbackVersion, pos, state, cycle, loop) {
  return event("clock", i, { playbackVersion, position: String(pos), state, cycle: String(cycle), loop });
}

function scenario() {
  const playback = {
    version: 2,
    source: "file",
    state: "playing",
    position: "1",
    duration: "4",
    loop: true,
    appliedFrame: at(-3),
    underruns: 0,
    outputSuppressed: true,
    error: null,
  };
  const graph = { mode: "playback", epoch: 1, input: null, raw1: "decoded-stereo-graph-rate-before-effects", playback };
  const rows = [
    event("record", 0),
    event("graph", 0, graph),
    clock(0, 2, 2, "playing", 0, true),
    clock(3, 3, 1, "paused", 1, true),
    clock(5, 4, 1, "playing", 1, true),
    event("pause", 6),
    event("resume", 9),
    clock(9, 4, 1, "playing", 2, true),
    event("patch", 10, { revision: 1 }),
    clock(10, 5, 2, "playing", 2, false),
    clock(14, 5, 4, "ended", 2, false),
    clock(16, 6, 0, "playing", 0, false),
    event("stop", 18),
  ];
  // 手列源帧，空白表示暂停或自然结束后的静音，不从时钟生成期望值。
  const sequence = [2, 3, 0, null, null, 1, 1, 2, 3, null, null, null, null, 0, 1];
  return {
    rows,
    playback,
    sequence,
    source: wav(4, false),
    parts: [
      [0, 1],
      [1, 5],
      [9, 9],
    ],
  };
}

// 错误副本也重新封存，使媒体错误独立于目录和摘要错误。
function fixture(t, edit = () => {}) {
  const base = mkdtempSync(join(tmpdir(), "alignment-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "take-06");
  const path = join(base, "private.wav");
  const spec = scenario();
  edit(spec);
  const { rows, source, parts, sequence } = spec;
  writeFileSync(path, source);
  const stop = rows.at(-1);
  const frames = stop.sessionFrame;
  function track(id, tap) {
    const dir = join(root, "tracks", id);
    mkdirSync(dir, { recursive: true });
    let session = 0;
    const segments = parts.map(([i, n], index) => {
      const bytes = wav(n, true);
      if (!tap) {
        for (let j = 0; j < n; j++) {
          const pos = sequence[session + j];
          if (pos === null || pos === undefined) continue;
          for (let c = 0; c < 2; c++) bytes.writeFloatLE(values[2 * pos + c] / 32768, 44 + 8 * j + 4 * c);
        }
        spec.changeRaw?.(bytes, index);
      }
      writeFileSync(join(dir, `0000000${index}.wav`), bytes);
      const sessionFrame = String(session);
      session += n;
      return { index, frame: at(i), sessionFrame, n, bytes: bytes.length, committed: true, sha256: hash(bytes) };
    });
    return {
      id,
      tap,
      channelMap: ["L", "R"],
      sampleRate: 48000,
      epoch: 1,
      latencyFrames: 0,
      startFrame: at(0),
      frameCount: frames,
      segments,
      journal: [],
    };
  }
  const tracks = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"].map(track);
  function log(name, list) {
    const text = list.map((row) => JSON.stringify(row) + "\n").join("");
    writeFileSync(join(root, `${name}.ndjson`), text);
    return { bytes: Buffer.byteLength(text), sha256: hash(text) };
  }
  const take = {
    format: "audiolens-native-pcm-v1",
    replayable: false,
    id: "take-06",
    rate: 48000,
    epoch: 1,
    status: "complete",
    failure: null,
    frames,
    sourceEnd: stop.frame,
    missingFrames: "0",
    tracks,
    events: log("events", rows),
    markers: log("markers", []),
  };
  const index = JSON.stringify({ ...take, indexSha256: hash(JSON.stringify(take)) });
  for (const name of ["session", "recovery"]) writeFileSync(join(root, `${name}.json`), index);
  const sums = tracks.map(({ id, segments }) => ({ id, sha256: segments.map((s) => s.sha256) }));
  writeFileSync(join(root, "checksums.json"), JSON.stringify(sums));
  return () => inspectMediaAlignment(root, path);
}

test("独立源跨段、暂停、录制空档、循环、结束及再播，保留大帧号", (t) => {
  const result = fixture(t)();
  const expected = {
    scope: "development-only",
    frames: "15",
    samples: 30,
    maxAbs: 0,
    segments: 3,
    blocks: 7,
    pausedFrames: 2,
    pauses: 1,
    recordingPauses: 1,
    loops: "2",
    endedFrames: 4,
    restarts: 1,
    startFrame: at(0),
    endFrame: at(18),
    coveredFrames: "15",
    skippedFrames: "3",
    sourceSha256: hash(wav(4, false)),
  };
  for (const [key, value] of Object.entries(expected)) assert.equal(result[key], value, key);
  const json = JSON.stringify(result);
  assert.ok(json.length < 1024);
  assert.doesNotMatch(json, /private|take-06|pass|T06|OUT08/i);
});

test("真实 60 秒段尾落在媒体块中间", (t) => {
  const n = 60 * 48000;
  const run = fixture(t, (s) => {
    s.parts = [
      [0, n],
      [n, 2],
    ];
    s.playback.state = "paused";
    s.rows.length = 2;
    for (let i = 0; i < n - 1; i += 2048) {
      s.rows.push({ ...clock(i, 2, 1, "paused", 0, true), sessionFrame: String(i) });
    }
    s.rows.push({ ...clock(n - 1, 3, 1, "playing", 0, true), sessionFrame: String(n - 1) });
    s.rows.push({ ...event("stop", n + 2), sessionFrame: String(n + 2) });
    s.sequence = { [n - 1]: 1, [n]: 2, [n + 1]: 3 };
  });
  const result = run();
  assert.equal(result.pausedFrames, n - 1);
  assert.equal(result.coveredFrames, String(n + 2));
});

for (const [name, edit, reason] of [
  ["源右声道被改", (s) => s.source.writeInt16LE(0, 64), /样本不符/],
  ["源采样率错误", (s) => s.source.writeUInt32LE(44100, 24), /采样率/],
  ["源数据块越界", (s) => s.source.writeUInt32LE(20, 50), /越界/],
  ["暂停泄漏", (s) => (s.sequence[4] = 1), /样本不符/],
  ["结束块尾泄漏", (s) => (s.sequence[9] = 2), /样本不符/],
  ["原声段头损坏", (s) => (s.changeRaw = (b) => b.writeUInt16LE(1, 20)), /编码/],
  ["错误来源", (s) => (s.playback.source = "demo"), /播放图/],
  ["未抑制输出", (s) => (s.playback.outputSuppressed = false), /播放图/],
  ["缺首时钟", (s) => s.rows.splice(2, 1), /缺少媒体时钟/],
  ["错周期", (s) => (s.rows[3].data.cycle = "0"), /不连续/],
  ["恢复跳帧", (s) => (s.rows[4].data.position = "2"), /不连续/],
  ["空档中操作不可证", (s) => s.rows[7].data.playbackVersion++, /缺少生效时钟/],
  ["录制恢复错位", (s) => (s.rows[7].data.position = "2"), /不连续/],
  ["循环变化跳帧", (s) => (s.rows[9].data.position = "3"), /不连续/],
  ["版本跳变", (s) => s.rows[9].data.playbackVersion++, /版本跳变/],
  ["故障时钟", (s) => (s.rows[10].data.state = "faulted"), /播放故障/],
  ["再播错位", (s) => (s.rows[11].data.position = "1"), /从零开始/],
  ["事件会话帧错误", (s) => (s.rows[11].sessionFrame = "12"), /事件录音帧/],
])
  test(`拒绝${name}`, (t) => assert.throws(fixture(t, edit), reason));
