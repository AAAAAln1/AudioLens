import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectNativeTake } from "../../../scripts/live/judges/t06-native.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const at = (offset) => String(2n ** 53n + BigInt(offset));
const event = (kind, offset, session, data = null) => ({
  data,
  frame: at(offset),
  kind,
  sessionFrame: String(session),
});

// 小型合成夹具仅验证复核器分支，不作为验收录音。
function fixture(t, capture = true) {
  const base = mkdtempSync(join(tmpdir(), "native-t06-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const id = "take-a1";
  const root = join(base, id);
  const file = (...names) => join(root, ...names);
  const events = [
    event("record", 0, 0),
    event("graph", 0, 0, {}),
    event("patch", 1, 1, { gain: 2 }),
    event("pause", 2, 2),
    event("clock", 3, 2, { ppm: 3 }),
    event("emergency", 4, 2, { muted: true }),
    event("resume", 5, 2),
    event("stop", 8, 5),
  ];
  const markers = [event("marker", 4, 2, {})];
  function track(name, tap, source = false) {
    const sampleRate = source ? 44100 : 48000;
    const dir = file("tracks", name);
    mkdirSync(dir, { recursive: true });
    const segments = (source ? [4, 2] : [2, 3]).map((n, index) => {
      const h = Buffer.from(
        "524946460000000057415645666d742010000000030002000000000000000000080020006461746100000000",
        "hex",
      );
      h.writeUInt32LE(36 + n * 8, 4);
      h.writeUInt32LE(sampleRate, 24);
      h.writeUInt32LE(sampleRate * 8, 28);
      h.writeUInt32LE(n * 8, 40);
      const wav = Buffer.concat([h, Buffer.alloc(n * 8, index + 1)]);
      writeFileSync(join(dir, `0000000${index}.wav`), wav);
      return {
        index,
        frame: source ? String(index ? 110 : 100) : at(index * 5),
        sessionFrame: String(index * (source ? 4 : 2)),
        n,
        bytes: wav.length,
        committed: true,
        sha256: hash(wav),
      };
    });
    return {
      id: name,
      tap,
      channelMap: source ? ["M", "M"] : ["L", "R"],
      sampleRate,
      epoch: 1,
      latencyFrames: 0,
      startFrame: segments[0].frame,
      frameCount: source ? "6" : "5",
      segments,
      journal: [],
    };
  }
  const take = {
    format: capture ? "audiolens-native-source-v1" : "audiolens-native-pcm-v1",
    replayable: false,
    id,
    rate: 48000,
    epoch: 1,
    status: "complete",
    failure: null,
    frames: "5",
    sourceEnd: at(8),
    missingFrames: "0",
    tracks: capture
      ? [track("aligned1", 0), track("voice", 4), track("mix", 5)]
      : ["raw1", "raw2", "raw3", "raw4", "voice", "mix"].map((name, i) => track(name, i)),
  };
  if (capture) take.source = track("raw1", 0, true);
  function publish() {
    for (const [name, rows] of [
      ["events", events],
      ["markers", markers],
    ]) {
      const content = rows.map((row) => JSON.stringify(row) + "\n").join("");
      writeFileSync(file(`${name}.ndjson`), content);
      take[name] = { bytes: Buffer.byteLength(content), sha256: hash(content) };
    }
    const bytes = JSON.stringify({ ...take, indexSha256: hash(JSON.stringify(take)) });
    for (const name of ["session.json", "recovery.json"]) writeFileSync(file(name), bytes);
    const list = [...take.tracks, ...(take.source ? [take.source] : [])].map(({ id, segments }) => ({
      id,
      sha256: segments.map((s) => s.sha256),
    }));
    writeFileSync(file("checksums.json"), JSON.stringify(list));
  }
  publish();
  return { root, file, take, events, markers, publish };
}

test("六轨图时钟跨暂停，PCM 摘要不含 WAV 头", (t) => {
  const { root } = fixture(t, false);
  const result = inspectNativeTake(root);
  assert.equal(result.frames, "5");
  assert.equal(result.rate, 48000);
  assert.equal(result.tracks.length, 6);
  for (const track of result.tracks)
    assert.equal(track.pcm, hash(Buffer.concat([Buffer.alloc(16, 1), Buffer.alloc(24, 2)])));
});

test("原始采集使用独立时钟和帧数，允许单声道和立体声映射", (t) => {
  const { root, take, publish } = fixture(t);
  const { tracks } = inspectNativeTake(root);
  assert.deepEqual(
    tracks.map((s) => s.id),
    ["aligned1", "voice", "mix", "raw1"],
  );
  assert.equal(tracks[3].frames, "6");
  assert.equal(tracks[3].rate, 44100);
  take.source.channelMap = ["L", "R"];
  publish();
  assert.deepEqual(inspectNativeTake(root).tracks, tracks);
});

test("暂停期间允许直接停止", (t) => {
  const { root, take, events, publish } = fixture(t);
  events.splice(-1, 1, event("pause", 8, 5), event("stop", 10, 5));
  take.sourceEnd = at(10);
  publish();
  assert.equal(inspectNativeTake(root).frames, "5");
});

for (const [name, mutate] of Object.entries({
  incomplete: ({ take }) => (take.status = "incomplete"),
  missing: ({ take }) => (take.missingFrames = "1"),
  journal: ({ take }) => take.source.journal.push({}),
  traversal: ({ take }) => (take.tracks[0].id = "../raw1"),
  tap: ({ take }) => (take.tracks[1].tap = 1),
  channel: ({ take }) => (take.source.channelMap = ["M", "R"]),
  count: ({ take }) => (take.source.frameCount = "5"),
  overlap: ({ take }) => (take.source.segments[1].frame = "103"),
  compressed: ({ take }) => (take.source.segments[1].sessionFrame = "5"),
  bytes: ({ take }) => take.source.segments[0].bytes++,
  graph: ({ take }) => take.tracks.forEach((s) => (s.segments[1].frame = at(4))),
  order: ({ events }) => (events[5].frame = at(2)),
  paused: ({ events }) => (events[4].sessionFrame = "3"),
  marker: ({ markers }) => (markers[0].sessionFrame = "4"),
  resume: ({ events }) => (events[6].kind = "pause"),
  stop: ({ events }) => events.pop(),
  end: ({ take }) => (take.sourceEnd = at(9)),
  wav: ({ file, take }) => {
    const path = file("tracks", "raw1", "00000000.wav");
    const bytes = readFileSync(path);
    bytes.writeUInt32LE(48000, 24);
    writeFileSync(path, bytes);
    take.source.segments[0].sha256 = hash(bytes);
  },
}))
  test(`重算所有清单仍拒绝 ${name}`, (t) => {
    const f = fixture(t);
    mutate(f);
    f.publish();
    assert.throws(() => inspectNativeTake(f.root), { code: "INVALID_EVIDENCE" });
  });

for (const path of [
  "fault.json",
  "tracks/raw1/tmp.part",
  "recovery.json",
  "checksums.json",
  "events.ndjson",
  "markers.ndjson",
  "tracks/mix/00000001.wav",
])
  test(`拒绝额外文件或损坏 ${path}`, (t) => {
    const { file, root } = fixture(t);
    writeFileSync(file(path), "x");
    assert.throws(() => inspectNativeTake(root), { code: "INVALID_EVIDENCE" });
  });

test("拒绝相同长度 PCM 篡改", (t) => {
  const { file, root } = fixture(t);
  const path = file("tracks", "raw1", "00000000.wav");
  const bytes = readFileSync(path);
  bytes[44]++;
  writeFileSync(path, bytes);
  assert.throws(() => inspectNativeTake(root), /WAV/);
});
