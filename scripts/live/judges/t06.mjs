import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import dictionary from "../../../contracts/live/parameters.v1.json" with { type: "json" };
import dsp from "../../../config/live-dsp.json" with { type: "json" };
import legacy from "../../../config/live-legacy-dsp.json" with { type: "json" };
import { EvidenceError, requireObject } from "./errors.mjs";
import { check, inventory, metadata, scan } from "./t06-disk.mjs";

const parameters = new Map(dictionary.parameters.map((p) => [p.id, p]));
const ids = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
const stateBytes = (7 * 1280 + 4 * 72 + 1) * 8;
const digest = (data) => createHash("sha256").update(data).digest("hex");

function frame(value, path) {
  check(typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) < 2n ** 64n, path, "非法帧号");
  return BigInt(value);
}

function patch(values, rate, path, full = false) {
  const entries = Object.entries(requireObject(values, path));
  check(full ? entries.length === parameters.size : entries.length > 0, path, "参数数量错误");
  for (const [id, value] of entries) {
    const p = parameters.get(id);
    check(
      p &&
        Number.isFinite(value) &&
        value >= p.min &&
        value <= p.max &&
        Math.abs(Math.round(value / p.step) * p.step - value) <= 1e-6 &&
        (!id.endsWith(".hz") || value <= rate * 0.45),
      `${path}.${id}`,
      "未知参数、越界或步长错误",
    );
  }
}

function state(path, hash, rate) {
  const bytes = metadata(path, stateBytes);
  check(bytes.length === stateBytes && digest(bytes) === hash, path, "状态快照长度或散列错误");
  for (let i = 0; i < bytes.length; i += 8) check(Number.isFinite(bytes.readDoubleLE(i)), path, "非有限状态");
  // 七个内核的快照头依次保存采样率、帧号高低字及紧急静音位。
  const word = (i) => bytes.readDoubleLE(i * 8);
  const count = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  for (let base = 0; base < 7 * 1280; base += 1280) {
    check(
      word(base) === rate &&
        count(word(base + 1), 0xffffffff) &&
        count(word(base + 2), 0xffffffff) &&
        count(word(base + 3), 1),
      path,
      "内核快照时钟或静音错误",
    );
    for (let i = 6; i <= 18; i += 3) check(count(word(base + i), 96000), path, "平滑剩余帧数错误");
  }
  for (let i = 0; i < 4; i++) {
    const at = 7 * 1280 + 72 * i;
    for (const k of [64, 65, 66, 68]) check(word(at + k) >= 0 && word(at + k) <= 1, path, "发送或闪避值错误");
    check(
      count(word(at + 67) / 2, 31) &&
        count(word(at + 69), 192001) &&
        word(at + 70) >= 0 &&
        word(at + 71) >= 0 &&
        word(at + 71) <= 2,
      path,
      "通道状态错误",
    );
  }
  check([0, 1].includes(bytes.readDoubleLE(stateBytes - 8)), path, "静音状态错误");
}

// 由独立日志推导半开区间，暂停期间可变参，也允许从暂停直接停止。
function timeline(root, take) {
  const file = join(root, "events.ndjson");
  const log = metadata(file);
  const names = ["session.json", "events.ndjson", "markers.ndjson", "checksums.json", "tracks"];
  const spans = [];
  const counts = { record: 0, pause: 0, stop: 0, patch: 0, emergency: 0 };
  let offset = 0,
    previous = 0n,
    start = null,
    total = 0n;
  for (const [i, indexed] of take.events.entries()) {
    const path = `events.ndjson[${i}]`;
    const end = log.indexOf(10, offset);
    check(
      end > offset && log.subarray(offset, end).equals(Buffer.from(JSON.stringify(indexed))),
      path,
      "事件与索引不符",
    );
    const e = JSON.parse(log.toString("utf8", offset, end));
    offset = end + 1;
    const at = frame(e.frame, path);
    check(at >= previous && !counts.stop && (i || e.kind === "record"), path, "事件顺序错误");
    previous = at;
    check(typeof e.kind === "string" && Object.hasOwn(counts, e.kind), path, "未知事件");
    counts[e.kind]++;
    const extra = { patch: "values", record: "stateHash", emergency: "muted" }[e.kind];
    check(
      Object.keys(e).every((k) => ["kind", "frame", "channel", extra].includes(k)),
      path,
      "多余事件字段",
    );
    if (e.kind === "patch") {
      check(
        Number.isInteger(e.channel) && e.channel >= 0 && e.channel < 4 && take.mask & (1 << e.channel),
        path,
        "无效通道",
      );
      patch(e.values, take.rate, path);
      continue;
    }
    check(e.channel === -1, path, "全局事件通道错误");
    if (e.kind === "record") {
      check(start === null, path, "重复开始");
      start = at;
      const name = `state-${i}.bin`;
      names.push(name);
      state(join(root, name), e.stateHash, take.rate);
    } else if (e.kind === "emergency") {
      check(typeof e.muted === "boolean", path, "紧急静音值错误");
    } else {
      check(start !== null || e.kind === "stop", path, "重复暂停");
      if (start !== null && start < at) {
        spans.push({ start, end: at });
        total += at - start;
      }
      start = null;
    }
  }
  check(offset === log.length && counts.stop === 1 && total > 0n, file, "事件日志未正确结束");
  check(total === frame(take.frames, "session.frames"), file, "有效采集帧总数不符");
  inventory(root, names);
  return { spans, counts, total, eventsSha256: digest(log) };
}

function readSession(root, options) {
  check(lstatSync(root).isDirectory(), root, "要求普通工程目录");
  const path = join(root, "session.json");
  const bytes = metadata(path);
  const t = JSON.parse(bytes.toString("utf8"));
  check(bytes.equals(Buffer.from(JSON.stringify(t))), path, "非 Writer 序列化或重复键");
  const fields = [
    "version",
    "algorithm",
    "dspHash",
    "id",
    "epoch",
    "mask",
    "rate",
    "initial",
    "status",
    "frames",
    "tracks",
    "gaps",
    "events",
  ];
  check(equal(Object.keys(t).sort(), fields.sort()), path, "未知或缺失工程字段");
  check(
    typeof t.id === "string" && /^take-[a-f\d-]{1,64}$/.test(t.id) && basename(root) === t.id,
    path,
    "工程 ID 错误",
  );
  const expected = options.legacy === true ? legacy.sha256 : dsp.sha256;
  check(t.version === 2 && t.algorithm === "audiolens-mixer-v2" && t.dspHash === expected, path, "版本或 DSP 不匹配");
  check(t.status === "complete" && equal(t.gaps, []), path, "录音未完成或有缺口");
  check(Number.isSafeInteger(t.epoch) && t.epoch >= 0 && [44100, 48000, 96000].includes(t.rate), path, "时钟错误");
  check(Number.isInteger(t.mask) && t.mask > 0 && t.mask <= 15, path, "输入掩码错误");
  for (const key of ["mask", "rate", "frames"]) {
    if (options[key] !== undefined) check(t[key] === options[key], key, "与外部期望不符");
  }
  check(Array.isArray(t.initial) && t.initial.length === 4 && Array.isArray(t.events), path, "初始图或事件缺失");
  t.initial.forEach((v, i) => patch(v, t.rate, `initial[${i}]`, true));
  const tracks = ids.filter((_, tap) => tap === 5 || t.mask & (1 << (tap === 4 ? 0 : tap)));
  check(
    Array.isArray(t.tracks) &&
      equal(
        t.tracks.map((tr) => tr.id),
        tracks,
      ),
    path,
    "轨道索引不完整",
  );
  inventory(join(root, "tracks"), tracks);
  // 当前 W Writer 仅创建空标记文件，未知扩展不作成功判定。
  metadata(join(root, "markers.ndjson"), 0);
  return t;
}

function inspectTrack(root, t, tr, time, scratch) {
  const dir = join(root, "tracks", tr.id);
  const tap = ids.indexOf(tr.id);
  check(
    Object.keys(tr).length === 10 &&
      tr.tap === tap &&
      tr.latencyFrames === (tap === 5 ? 64 : 0) &&
      tr.sampleRate === t.rate &&
      equal(tr.channelMap, ["L", "R"]) &&
      tr.epoch === t.epoch &&
      tr.startFrame === String(time.spans[0].start) &&
      tr.frameCount === t.frames &&
      equal(tr.journal, []) &&
      Array.isArray(tr.segments),
    dir,
    "轨道时钟、格式或提交状态错误",
  );
  const names = tr.segments.map((_, i) => `${String(i).padStart(8, "0")}.wav`);
  inventory(dir, names);
  const pcm = createHash("sha256");
  const segments = [];
  let total = 0n,
    bytes = 0n;
  const limit = BigInt(Math.min(t.rate * 60, Math.floor((256 * 1024 ** 2 - 44) / 8)));
  // 每个有效区间从头封段，不按索引声称的长度推进源时钟。
  for (const span of time.spans) {
    for (let at = span.start; at < span.end; ) {
      const i = segments.length;
      const s = tr.segments[i];
      const n = span.end - at < limit ? span.end - at : limit;
      check(
        s &&
          Object.keys(s).length === 7 &&
          s.index === i &&
          s.committed === true &&
          s.frame === String(at) &&
          s.sessionFrame === String(total) &&
          s.n === Number(n),
        `${dir}[${i}]`,
        "封段、提交标记或帧映射错误",
      );
      const file = join(dir, names[i]);
      const actual = scan(file, t.rate, n, pcm, scratch);
      check(actual.bytes === s.bytes && actual.sha256 === s.sha256, file, "真实字节或 SHA-256 与索引不符");
      segments.push({ name: names[i], frame: String(at), sessionFrame: String(total), ...actual });
      bytes += BigInt(actual.bytes);
      total += BigInt(actual.n);
      at += n;
    }
  }
  check(segments.length === names.length && total === time.total, dir, "段数或总帧不符");
  return { id: tr.id, frames: String(total), bytes: String(bytes), pcmSha256: pcm.digest("hex"), segments };
}

// SegmentSource.volumes 仅在段边界换卷，不能按固定字节数切开一个段。
export function t06VolumeFrames(segments) {
  const volumes = [0];
  for (const s of segments) {
    if ((volumes.at(-1) + s.n) * 8 > 0xffffffff - 36) volumes.push(0);
    volumes[volumes.length - 1] += s.n;
  }
  return volumes;
}

function exportsFor(t, tracks, options, scratch) {
  if (options.exportDir === undefined) {
    check(options.exportTracks === undefined, "exportDir", "缺少导出目录");
    return [];
  }
  const selected = options.exportTracks ?? tracks.map((tr) => tr.id);
  check(
    Array.isArray(selected) && selected.length > 0 && new Set(selected).size === selected.length,
    "exportTracks",
    "导出轨道错误",
  );
  const files = [];
  for (const id of selected) {
    const track = tracks.find((tr) => tr.id === id);
    check(track, "exportTracks", "未知轨道");
    const volumes = t06VolumeFrames(track.segments);
    volumes.forEach((n, i) => files.push({ id, n, name: `${t.id}-${id}-${String(i + 1).padStart(3, "0")}.wav` }));
  }
  inventory(
    options.exportDir,
    files.map((f) => f.name),
  );
  for (const id of selected) {
    const pcm = createHash("sha256");
    for (const file of files.filter((f) => f.id === id)) {
      Object.assign(file, scan(join(options.exportDir, file.name), t.rate, BigInt(file.n), pcm, scratch));
    }
    check(pcm.digest("hex") === tracks.find((tr) => tr.id === id).pcmSha256, id, "导出 PCM 与工程不一致");
  }
  return files;
}

/** 同步复核已冻结的 take-* 目录。firstTap 按干轨 ID 传独立交错 f32le 文件路径。
 * pass 仅指已提供的工程及对照，发布层还需核查 firstTapVerified 和其他 T06 场景。
 */
export function recomputeT06(directory, options = {}) {
  try {
    const root = resolve(directory);
    const keys = ["mask", "rate", "frames", "firstTap", "exportDir", "exportTracks", "legacy"];
    check(options.legacy === undefined || typeof options.legacy === "boolean", "legacy", "旧构建选择不合法");
    check(
      Object.keys(requireObject(options, "options")).every((key) => keys.includes(key)),
      "options",
      "未知选项",
    );
    const t = readSession(root, options);
    const time = timeline(root, t);
    const scratch = Buffer.allocUnsafe(256 * 1024);
    const tracks = t.tracks.map((tr) => inspectTrack(root, t, tr, time, scratch));
    const sums = tracks.map(({ id, segments }) => ({ id, sha256: segments.map((s) => s.sha256) }));
    const file = join(root, "checksums.json");
    check(metadata(file).equals(Buffer.from(JSON.stringify(sums))), file, "段散列清单不符");
    const dry = tracks.filter((tr) => tr.id.startsWith("raw"));
    if (options.firstTap !== undefined) {
      const refs = requireObject(options.firstTap, "firstTap");
      check(
        equal(
          Object.keys(refs).sort(),
          dry.map((tr) => tr.id),
        ),
        "firstTap",
        "第一取点须覆盖所有干轨",
      );
      for (const tr of dry) {
        const pcm = createHash("sha256");
        scan(refs[tr.id], t.rate, time.total, pcm, scratch, true);
        check(pcm.digest("hex") === tr.pcmSha256, tr.id, "第一取点 PCM 散列不符");
      }
    }
    const exports = exportsFor(t, tracks, options, scratch);
    return {
      test: "T06",
      scope: "W-project",
      id: t.id,
      rate: t.rate,
      mask: t.mask,
      expectedFrames: String(time.total),
      actualFrames: tracks[0].frames,
      events: time.counts,
      eventsSha256: time.eventsSha256,
      tracks,
      exports,
      firstTapVerified: options.firstTap !== undefined,
      pass: true,
    };
  } catch (error) {
    if (error instanceof EvidenceError) throw error;
    throw new EvidenceError("INVALID_EVIDENCE", error.message, error.path ?? directory);
  }
}
