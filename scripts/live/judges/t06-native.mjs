import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { requireObject } from "./errors.mjs";
import { check, inventory, metadata, scan } from "./t06-disk.mjs";

const pcm = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
const rates = [44100, 48000, 96000];
const hash = (data) => createHash("sha256").update(data).digest("hex");
const u32 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const wavName = (i) => `${String(i).padStart(8, "0")}.wav`;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function frame(value, path) {
  check(typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) < 2n ** 64n, path, "非法帧号");
  return BigInt(value);
}

// 索引由 Rust 结构体按字段顺序紧凑序列化，不能用任意顺序的自洽 JSON 替代。
function fields(value, keys, path) {
  check(equal(Object.keys(requireObject(value, path)), keys.split(" ")), path, "索引字段错误");
}

function index(root) {
  inventory(root, ["session.json", "recovery.json", "checksums.json", "events.ndjson", "markers.ndjson", "tracks"]);
  const file = join(root, "session.json");
  const bytes = metadata(file);
  check(metadata(join(root, "recovery.json")).equals(bytes), file, "恢复副本不一致");
  const take = JSON.parse(decoder.decode(bytes));
  const capture = take.format === "audiolens-native-source-v1";
  check(capture || take.format === "audiolens-native-pcm-v1", file, "未知录音格式");
  fields(
    take,
    `format replayable id rate epoch status failure frames sourceEnd missingFrames tracks${capture ? " source" : ""} events markers indexSha256`,
    file,
  );
  const { indexSha256, ...body } = take;
  check(
    bytes.equals(Buffer.from(JSON.stringify(take))) && hash(JSON.stringify(body)) === indexSha256,
    file,
    "索引校验失败",
  );
  check(take.id === basename(root) && /^take-[a-f0-9-]{1,64}$/.test(take.id), file, "工程标识错误");
  check(rates.includes(take.rate) && u32(take.epoch) && take.replayable === false, file, "录音配置错误");
  check(
    take.status === "complete" && take.failure === null && take.missingFrames === "0" && frame(take.frames, file) > 0n,
    file,
    "录音未完整关闭",
  );
  check(Array.isArray(take.tracks) && take.tracks.length === (capture ? 3 : 6), file, "轨道数量错误");
  if (capture) requireObject(take.source, file);
  return take;
}

function* log(root, take, name) {
  const path = join(root, `${name}.ndjson`);
  const info = take[name];
  fields(info, "bytes sha256", path);
  const bytes = metadata(path);
  check(bytes.length === info.bytes && hash(bytes) === info.sha256, path, "日志长度或校验错误");
  let previous = 0n;
  for (let offset = 0; offset < bytes.length; ) {
    const end = bytes.indexOf(10, offset);
    check(end > offset, path, "日志截断或含空行");
    const row = requireObject(JSON.parse(decoder.decode(bytes.subarray(offset, end))), path);
    const at = frame(row.frame, path);
    check(Object.keys(row).length === 4 && typeof row.kind === "string" && at >= previous, path, "事件字段或顺序错误");
    if (["record", "pause", "resume", "stop"].includes(row.kind)) check(row.data === null, path, "控制事件载荷错误");
    else requireObject(row.data, path);
    yield { at, session: frame(row.sessionFrame, path), kind: row.kind };
    previous = at;
    offset = end + 1;
  }
}

// 独立累计有效区间。暂停时图时钟继续走，录音时钟冻结，标记也遵守相同映射。
function timeline(root, take) {
  const spans = [];
  const markers = log(root, take, "markers");
  let marker = markers.next().value;
  let start, previous;
  let total = 0n;
  let stopped = false;
  for (const { at, session, kind } of log(root, take, "events")) {
    check(!stopped && (previous === undefined) === (kind === "record"), root, "录音起止事件错误");
    if (kind === "record") previous = at;
    while (marker && marker.at <= at) {
      check(
        marker.kind === "marker" &&
          marker.at >= previous &&
          marker.session === total + (start === undefined ? 0n : marker.at - previous),
        root,
        "标记时钟错误",
      );
      marker = markers.next().value;
    }
    if (start !== undefined) total += at - previous;
    check(session === total, root, "事件录音帧错误");
    if (kind === "record" || kind === "resume") {
      check(start === undefined, root, "未暂停就继续");
      start = at;
    } else if (kind === "pause" || kind === "stop") {
      stopped = kind === "stop";
      check(stopped || start !== undefined, root, "重复暂停");
      if (start !== undefined && start < at) spans.push({ start, end: at });
      start = undefined;
    } else {
      check(["graph", "patch", "clock", "emergency", "device", "anomaly"].includes(kind), root, "未知事件");
    }
    previous = at;
  }
  check(
    stopped && !marker && previous === frame(take.sourceEnd, root) && String(total) === take.frames,
    root,
    "时间线终点或有效帧数错误",
  );
  return spans;
}

function inspectTrack(root, take, track, id, spans, scratch) {
  const dir = join(root, "tracks", id);
  fields(track, "id tap channelMap sampleRate epoch latencyFrames startFrame frameCount segments journal", dir);
  const raw = track === take.source;
  const { sampleRate: rate, segments, frameCount: frames } = track;
  check(track.id === id && track.tap === (id === "aligned1" ? 0 : pcm.indexOf(id)), dir, "轨道身份错误");
  check(
    track.epoch === take.epoch && u32(track.latencyFrames) && (!raw || track.latencyFrames === 0),
    dir,
    "轨道时钟或延迟错误",
  );
  check(equal(track.channelMap, ["L", "R"]) || (raw && equal(track.channelMap, ["M", "M"])), dir, "声道映射错误");
  check(rates.includes(rate) && (raw || (rate === take.rate && frames === take.frames)), dir, "轨道采样率或帧数错误");
  check(Array.isArray(segments) && segments.length && equal(track.journal, []), dir, "轨道未封段");
  inventory(
    dir,
    segments.map((_, i) => wavName(i)),
  );
  const digest = createHash("sha256");
  let end = frame(track.startFrame, dir);
  let total = 0n;
  let span = 0;
  let next = spans[0].start;
  for (const [i, part] of segments.entries()) {
    const path = join(dir, wavName(i));
    fields(part, "index frame sessionFrame n bytes committed sha256", path);
    const at = frame(part.frame, path);
    const { n } = part;
    check(
      part.index === i && part.committed === true && u32(n) && n > 0 && n <= rate * 60 && part.bytes === 44 + n * 8,
      path,
      "段编号、提交状态或长度错误",
    );
    check((i ? at >= end : at === end) && frame(part.sessionFrame, path) === total, path, "段起点或累计帧错误");
    end = at + BigInt(n);
    check(end < 2n ** 64n, path, "段终点溢出");
    if (!raw) {
      const ref = take.tracks[0].segments[i];
      check(ref?.frame === part.frame && ref.n === n, path, "图轨道分段不一致");
      check(next === at && end <= spans[span].end, path, "段与录音区间不一致");
      if (end === spans[span].end) {
        span++;
        next = spans[span]?.start;
      } else next = end;
    }
    const actual = scan(path, rate, BigInt(n), digest, scratch);
    check(actual.bytes === part.bytes && actual.sha256 === part.sha256, path, "WAV 校验错误");
    total += BigInt(actual.n);
  }
  check(total === frame(frames, dir) && (raw || span === spans.length), dir, "轨道总帧数错误");
  return { id, rate, frames, pcm: digest.digest("hex"), segments: segments.length };
}

/** 只读复核已关闭的 N 录音。仅证明磁盘内部一致性，不证明第一取点一致或图重放。 */
export function inspectNativeTake(dir) {
  const root = resolve(dir);
  const take = index(root);
  const spans = timeline(root, take);
  const ids = take.source ? ["aligned1", "voice", "mix", "raw1"] : pcm;
  const entries = take.source ? [...take.tracks, take.source] : take.tracks;
  inventory(join(root, "tracks"), ids);
  const scratch = Buffer.allocUnsafe(256 * 1024);
  const tracks = entries.map((track, i) => inspectTrack(root, take, track, ids[i], spans, scratch));
  const checksums = entries.map(({ id, segments }) => ({ id, sha256: segments.map((s) => s.sha256) }));
  const path = join(root, "checksums.json");
  check(metadata(path).equals(Buffer.from(JSON.stringify(checksums))), path, "校验清单错误");
  return { format: take.format, frames: take.frames, rate: take.rate, tracks };
}
