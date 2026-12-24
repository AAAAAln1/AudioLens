import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync } from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import dictionary from "../../../contracts/live/parameters.v1.json" with { type: "json" };
import dsp from "../../../config/live-dsp.json" with { type: "json" };
import { recomputeT06, t06VolumeFrames } from "../../../scripts/live/judges/t06.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const rate = 44100;
const state = Buffer.alloc(9249 * 8);
for (let k = 0; k < 7; k++) state.writeDoubleLE(rate, k * 1280 * 8);
const defaults = Object.fromEntries(dictionary.parameters.map((p) => [p.id, p.default]));

// 固定 44.1 kHz 双声道头，独立于 Writer 和复核器生成。
function wav(pcm) {
  const h = Buffer.from(
    "524946460000000057415645666d7420100000000300020044ac000020620500080020006461746100000000",
    "hex",
  );
  h.writeUInt32LE(36 + pcm.length, 4);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function fixture(ctx, long = false) {
  const base = mkdtempSync(join(tmpdir(), "t06-fixture-"));
  ctx.after(() => rmSync(base, { recursive: true, force: true }));
  const id = "take-a1";
  const dir = join(base, id);
  const exportDir = join(base, "exports");
  mkdirSync(exportDir);
  mkdirSync(dir);
  const firstTap = {};
  const start = 2n ** 53n - 2n;
  const span = long ? rate * 60 + 3 : 3;
  const at = (n) => String(start + BigInt(n));
  const total = String(span + 2);
  const events = [
    { kind: "record", frame: at(0), channel: -1, stateHash: hash(state) },
    { kind: "patch", frame: at(1), channel: 0, values: { pan: 0.25 } },
    { kind: "pause", frame: at(span), channel: -1 },
    { kind: "emergency", frame: at(span + 2), channel: -1, muted: false },
    { kind: "record", frame: at(span + 7), channel: -1, stateHash: hash(state) },
    { kind: "stop", frame: at(span + 9), channel: -1 },
  ];
  const take = {
    version: 2,
    algorithm: "audiolens-mixer-v2",
    dspHash: dsp.sha256,
    epoch: 1,
    id,
    rate,
    mask: long ? 2 : 15,
    initial: Array(4).fill(defaults),
    status: "complete",
    frames: total,
    gaps: [],
    tracks: [],
    events,
  };
  const save = () => {
    writeFileSync(join(dir, "session.json"), JSON.stringify(take));
    writeFileSync(join(dir, "events.ndjson"), events.map((e) => JSON.stringify(e) + "\n").join(""));
    const sums = take.tracks.map((tr) => ({ id: tr.id, sha256: tr.segments.map((s) => s.sha256) }));
    writeFileSync(join(dir, "checksums.json"), JSON.stringify(sums));
  };
  for (const i of [0, 4]) writeFileSync(join(dir, `state-${i}.bin`), state);
  writeFileSync(join(dir, "markers.ndjson"), "");
  const ids = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
  if (long) events[1].channel = 1;
  for (const tap of long ? [1, 5] : [0, 1, 2, 3, 4, 5]) {
    const track = ids[tap];
    const folder = join(dir, "tracks", track);
    mkdirSync(folder, { recursive: true });
    const segments = [];
    const chunks = [];
    let offset = 0;
    for (const [index, n] of (long ? [rate * 60, 3, 2] : [3, 2]).entries()) {
      const pcm = Buffer.alloc(n * 8);
      pcm.writeFloatLE((tap + 1) / 8, 0);
      pcm.writeFloatLE(-1.1 - index, pcm.length - 4);
      const bytes = wav(pcm);
      writeFileSync(join(folder, `0000000${index}.wav`), bytes);
      segments.push({
        index,
        n,
        frame: at(offset === span ? offset + 7 : offset),
        sessionFrame: String(offset),
        committed: true,
        bytes: bytes.length,
        sha256: hash(bytes),
      });
      offset += n;
      chunks.push(pcm);
    }
    take.tracks.push({
      tap,
      id: track,
      latencyFrames: tap === 5 ? 64 : 0,
      sampleRate: rate,
      epoch: 1,
      channelMap: ["L", "R"],
      frameCount: total,
      startFrame: at(0),
      journal: [],
      segments,
    });
    const all = Buffer.concat(chunks);
    if (tap < 4) {
      firstTap[track] = join(base, `${track}.f32le`);
      writeFileSync(firstTap[track], all);
    }
    writeFileSync(join(exportDir, `${id}-${track}-001.wav`), wav(all));
  }
  save();
  return {
    dir,
    take,
    events,
    save,
    options: { firstTap, exportDir, rate, frames: total, mask: take.mask },
    audio: join(dir, "tracks", "raw1", "00000000.wav"),
  };
}

function reject(f, pattern, options = {}) {
  assert.throws(() => recomputeT06(f.dir, options), { code: "INVALID_EVIDENCE", message: pattern });
}

test("fixture 六轨暂停恢复，精确跨越 2^53，外部第一取点和分轨导出", (ctx) => {
  const f = fixture(ctx);
  const before = readFileSync(f.audio);
  const r = recomputeT06(f.dir, f.options);
  assert.equal(r.pass, true);
  assert.equal(r.firstTapVerified, true);
  assert.equal(r.expectedFrames, "5");
  assert.equal(r.actualFrames, "5");
  assert.equal(r.exports.length, 6);
  assert.equal(r.tracks[0].bytes, "128");
  assert.equal(r.tracks[0].pcmSha256, hash(readFileSync(f.options.firstTap.raw1)));
  assert.equal(r.tracks[0].segments[1].frame, "9007199254741000");
  assert.equal(recomputeT06(f.dir).firstTapVerified, false);
  assert.deepEqual(readFileSync(f.audio), before);
  assert.doesNotThrow(() => JSON.stringify(r));
});

test("fixture 非连续掩码、跨 60 秒分块、10000 次改参、暂停后停止", (ctx) => {
  const f = fixture(ctx, true);
  f.events.at(-1).kind = "pause";
  f.events.push({ ...f.events.at(-1), kind: "stop" });
  f.events.splice(5, 0, ...Array(9999).fill({ ...f.events[1], frame: f.events[4].frame }));
  f.save();
  const r = recomputeT06(f.dir, f.options);
  assert.equal(r.events.patch, 10000);
  assert.equal(r.actualFrames, "2646005");
  assert.deepEqual(
    r.tracks.map((tr) => tr.id),
    ["raw2", "mix"],
  );
  assert.deepEqual(
    r.tracks[0].segments.map((s) => s.n),
    [2646000, 3, 2],
  );
});

for (const [label, mutate, pattern] of [
  ["未完成", (t) => (t.status = "incomplete"), /未完成/],
  ["未关闭", (t) => (t.status = "open"), /未完成/],
  ["缺口", (t) => t.gaps.push({ frame: "1", n: 1 }), /缺口/],
  ["未知版本", (t) => t.version++, /版本/],
  ["起始图缺参数", (t) => (t.initial[2] = {}), /参数/],
  ["错误静音值", (t) => (t.events[3].muted = 1), /静音/],
  ["改参越界", (t) => (t.events[1].values.pan = 1.1), /越界/],
  ["改参通道错误", (t) => (t.events[1].channel = 4), /通道/],
  ["帧号精度", (t) => (t.events[1].frame = 42), /帧号/],
  ["逆序", (t) => (t.events[2].frame = "0"), /顺序/],
  ["重复开始", (t) => (t.events[2].kind = "record"), /重复开始/],
  ["无停止", (t) => t.events.pop(), /未正确结束/],
  ["多一帧", (t) => (t.events[5].frame = "9007199254741003"), /总数/],
  ["缺轨", (t) => t.tracks.pop(), /索引/],
  ["目录跳转", (t) => (t.tracks[1].id = ".."), /索引/],
  ["错误延迟", (t) => (t.tracks[5].latencyFrames = 0), /时钟/],
  ["残留日志", (t) => t.tracks[0].journal.push({}), /提交状态/],
  ["未提交", (t) => (t.tracks[0].segments[0].committed = false), /提交标记/],
  ["错误源帧", (t) => (t.tracks[0].segments[1].frame = "9007199254741001"), /帧映射/],
  ["错误偏移", (t) => (t.tracks[0].segments[1].sessionFrame = "4"), /帧映射/],
  ["错误字节数", (t) => t.tracks[0].segments[0].bytes++, /真实字节/],
]) {
  test(`fixture 拒绝同步篡改索引和日志：${label}`, (ctx) => {
    const f = fixture(ctx);
    mutate(f.take);
    f.save();
    reject(f, pattern);
  });
}

test("fixture 重新散列仍拒绝各头字段损坏、非有限 PCM 和实际截断", (ctx) => {
  const f = fixture(ctx);
  const src = readFileSync(f.audio);
  for (const i of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40, 44]) {
    const bytes = Buffer.from(src);
    if (i === 44) bytes.writeFloatLE(NaN, i);
    else bytes[i] ^= 128;
    writeFileSync(f.audio, bytes);
    f.take.tracks[0].segments[0].sha256 = hash(bytes);
    f.save();
    reject(f, /00000000.wav/);
  }
  truncateSync(f.audio, src.length - 1);
  reject(f, /实际长度/);
});

test("fixture 外部基准发现同步改写音频和散列，缺干轨或帧数不符也拒绝", (ctx) => {
  const f = fixture(ctx);
  reject(f, /外部期望/, { frames: "6" });
  reject(f, /覆盖所有干轨/, { firstTap: {} });
  const bytes = readFileSync(f.audio);
  bytes[44] ^= 1;
  writeFileSync(f.audio, bytes);
  reject(f, /SHA-256/);
  f.take.tracks[0].segments[0].sha256 = hash(bytes);
  f.save();
  reject(f, /第一取点 PCM/, f.options);
  reject(f, /导出 PCM/, { exportDir: f.options.exportDir });
});

for (const [file, pattern] of [
  ["checksums.json", /清单/],
  ["events.ndjson", /事件/],
  ["markers.ndjson", /元数据/],
  ["state-4.bin", /快照/],
  ["tracks/raw2/00000001.wav.0.part", /未索引/],
]) {
  test(`fixture 拒绝损坏或多余文件 ${file}`, (ctx) => {
    const f = fixture(ctx);
    writeFileSync(join(f.dir, file), "x");
    reject(f, pattern);
  });
}

test("fixture 拒绝快照内部时钟错误，即使已更新散列", (ctx) => {
  const f = fixture(ctx);
  const bytes = Buffer.from(state);
  bytes.writeDoubleLE(48000, 0);
  writeFileSync(join(f.dir, "state-0.bin"), bytes);
  f.events[0].stateHash = hash(bytes);
  f.save();
  reject(f, /快照时钟/);
});

test("fixture RIFF 上限前最后一帧和下一卷", () => {
  const full = Math.floor((0xffffffff - 36) / 8);
  const size = rate * 60;
  const segments = Array(Math.floor(full / size)).fill({ n: size });
  segments.push({ n: full % size }, { n: 1 });
  assert.deepEqual(t06VolumeFrames(segments), [full, 1]);
});

// 显式开启大文件复测。硬链接复用临时夹具，复核器仍须完整读取每一段。
if (process.env.T06_LARGE === "1") {
  test("fixture 单轨累计超过 4 GiB，双轨逐段扫描", (ctx) => {
    const f = fixture(ctx, true);
    const n = 60 * rate;
    const count = 203;
    const total = String(n * count);
    f.take.frames = total;
    const start = BigInt(f.events[0].frame);
    f.events.splice(1, 5, { kind: "stop", channel: -1, frame: String(start + BigInt(total)) });
    rmSync(join(f.dir, "state-4.bin"));
    for (const tr of f.take.tracks) {
      const folder = join(f.dir, "tracks", tr.id);
      const first = tr.segments[0];
      tr.frameCount = total;
      tr.segments = [first];
      for (let index = 1; index < count; index++) {
        const file = join(folder, `${String(index).padStart(8, "0")}.wav`);
        if (index <= 2) rmSync(file);
        linkSync(join(folder, "00000000.wav"), file);
        tr.segments.push({
          ...first,
          index,
          frame: String(start + BigInt(index * n)),
          sessionFrame: String(index * n),
        });
      }
    }
    f.save();
    const r = recomputeT06(f.dir, { frames: total });
    for (const tr of r.tracks) {
      assert.ok(BigInt(tr.bytes) > 2n ** 32n);
      assert.equal(tr.frames, total);
      assert.deepEqual(t06VolumeFrames(tr.segments), [202 * n, n]);
    }
  });
}

test("fixture 拒绝缺失尾段和缺失导出卷", (ctx) => {
  const f = fixture(ctx);
  rmSync(join(f.options.exportDir, "take-a1-mix-001.wav"));
  reject(f, /文件缺失/, f.options);
  rmSync(join(f.dir, "tracks/mix/00000001.wav"));
  reject(f, /文件缺失/);
});
