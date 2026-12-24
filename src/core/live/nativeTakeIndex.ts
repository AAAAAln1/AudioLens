import { allSegments, digest, isFrame, isHash, segmentFrames, type Track } from "./segments";

interface LogInfo {
  bytes: number;
  sha256: string;
}
export type NativeTrack = Required<Track>;
interface Index {
  format: string;
  replayable: boolean;
  id: string;
  rate: number;
  epoch: number;
  status: "open" | "complete" | "incomplete";
  failure: string | null;
  frames: string;
  sourceEnd: string;
  missingFrames: string;
  tracks: NativeTrack[];
  source?: NativeTrack;
  events: LogInfo;
  markers: LogInfo;
  indexSha256: string;
}
const rates = [44100, 48000, 96000];
const pcm = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
const failures = [
  "CANCELLED",
  "STORAGE_FULL",
  "PERMISSION_DENIED",
  "WRITE_STALL",
  "OVERLOAD",
  "DISCONTINUITY",
  "INVALID_PCM",
  "INCOMPLETE_SESSION",
];
const u32 = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const max = 0xffffffffffffffffn;

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error("INCOMPLETE_SESSION");
}
function fields(value: object, names: string) {
  requireValid(
    value && !Array.isArray(value) && JSON.stringify(Object.keys(value)) === JSON.stringify(names.split(" ")),
  );
}
function frame(value: string) {
  requireValid(isFrame(value));
  return BigInt(value);
}

/** Rust 的摘要覆盖结构体字段顺序固定、无空白、去掉末尾摘要字段的 UTF-8。 */
export async function parseNativeIndex(text: string, name: string) {
  const index: Index = JSON.parse(text);
  const capture = index?.format === "audiolens-native-source-v1";
  if (!capture && index?.format !== "audiolens-native-pcm-v1") throw Error("UNSUPPORTED");
  fields(
    index,
    `format replayable id rate epoch status failure frames sourceEnd missingFrames tracks${capture ? " source" : ""} events markers indexSha256`,
  );
  const { indexSha256, ...body } = index;
  requireValid(isHash(indexSha256) && JSON.stringify(index) === text);
  requireValid((await digest(new TextEncoder().encode(JSON.stringify(body)).buffer)) === indexSha256);
  requireValid(index.id === name && /^take-[a-f0-9-]{1,64}$/.test(name));
  requireValid(index.replayable === false && rates.includes(index.rate) && u32(index.epoch));
  requireValid(["open", "complete", "incomplete"].includes(index.status));
  requireValid(index.failure === null || failures.includes(index.failure));
  requireValid(frame(index.sourceEnd) + frame(index.missingFrames) <= max && isFrame(index.frames));
  if (index.status === "complete")
    requireValid(index.failure === null && index.missingFrames === "0" && index.frames !== "0");
  for (const info of [index.events, index.markers]) {
    fields(info, "bytes sha256");
    requireValid(Number.isSafeInteger(info.bytes) && info.bytes >= 0 && isHash(info.sha256));
  }
  requireValid(Array.isArray(index.tracks) && index.tracks.length === (capture ? 3 : 6));
  const ids = capture ? ["aligned1", "voice", "mix", "raw1"] : pcm;
  const tracks = capture ? [...index.tracks, index.source!] : index.tracks;
  for (const [i, track] of tracks.entries()) {
    const raw = i === index.tracks.length;
    fields(track, "id tap channelMap sampleRate epoch latencyFrames startFrame frameCount segments journal");
    requireValid(track.id === ids[i] && track.tap === (track.id === "aligned1" ? 0 : pcm.indexOf(track.id)));
    const map = JSON.stringify(track.channelMap);
    requireValid(map === '["L","R"]' || (raw && map === '["M","M"]'));
    requireValid(track.epoch === index.epoch && u32(track.latencyFrames) && rates.includes(track.sampleRate));
    requireValid(
      raw ? track.latencyFrames === 0 : track.sampleRate === index.rate && track.frameCount === index.frames,
    );
    requireValid(Array.isArray(track.segments) && Array.isArray(track.journal) && track.journal.length <= 60);
    if (index.status === "complete") requireValid(track.journal.length === 0 && track.segments.length > 0);
    validateParts(track, raw ? track : tracks[0]!);
  }
  const checksums = JSON.stringify(
    tracks.map((track) => ({ id: track.id, sha256: allSegments(track).map((part) => part.sha256) })),
  );
  return { index, tracks, checksums };
}

function validateParts(track: NativeTrack, ref: NativeTrack) {
  requireValid(track.segments.length === ref.segments.length && track.journal.length === ref.journal.length);
  let end = frame(track.startFrame);
  let total = 0n;
  const reference = allSegments(ref);
  for (const [i, part] of allSegments(track).entries()) {
    fields(part, "index frame sessionFrame n bytes committed sha256");
    const journal = i >= track.segments.length;
    requireValid(part.committed === true && part.index === (journal ? i - track.segments.length : i));
    requireValid(u32(part.n) && part.n > 0 && part.n <= (journal ? track.sampleRate : segmentFrames(track.sampleRate)));
    requireValid(part.bytes === 44 + 8 * part.n && isHash(part.sha256));
    const start = frame(part.frame);
    requireValid((i === 0 ? start === end : start >= end) && part.sessionFrame === String(total));
    requireValid(part.frame === reference[i]!.frame && part.n === reference[i]!.n);
    end = start + BigInt(part.n);
    requireValid(end <= max);
    total += BigInt(part.n);
  }
  requireValid(total === frame(track.frameCount) && total <= BigInt(Number.MAX_SAFE_INTEGER));
}

function* rows(text: string) {
  for (let offset = 0; offset < text.length; ) {
    const next = text.indexOf("\n", offset);
    requireValid(next > offset);
    const row: { frame: string; sessionFrame: string; kind: string; data: unknown } = JSON.parse(
      text.slice(offset, next),
    );
    requireValid(row && Object.keys(row).length === 4 && typeof row.kind === "string" && Object.hasOwn(row, "data"));
    const { kind, data } = row;
    if (["record", "pause", "resume", "stop"].includes(kind)) requireValid(data === null);
    else if (kind !== "abort") requireValid(data && typeof data === "object" && !Array.isArray(data));
    yield { at: frame(row.frame), session: frame(row.sessionFrame), kind, data };
    offset = next + 1;
  }
}

/** 合并两份时钟有序的日志。暂停区间只推进图时钟，独立采集轨不套用图帧号。 */
export function validateTimeline(index: Index, events: string, markers: string) {
  const marks = rows(markers);
  let mark = marks.next().value;
  let previous: bigint | undefined;
  let active = false,
    ended = false,
    total = 0n;
  const parts = allSegments(index.tracks[0]!);
  let cursor = 0,
    next = 0n;
  const advance = (at: bigint) => {
    requireValid(previous !== undefined && previous <= at);
    while (mark && mark.at <= at) {
      requireValid(
        mark.kind === "marker" && mark.at >= previous && mark.session === total + (active ? mark.at - previous : 0n),
      );
      if (active) total = mark.session;
      previous = mark.at;
      mark = marks.next().value;
    }
    if (active) total += at - previous;
    previous = at;
  };
  const finishSpan = (end: bigint) => {
    // 断电时原轨的提交可先于图轨。只认图轨已发布的连续前缀，不补零。
    while (next < end && cursor < parts.length) {
      const part = parts[cursor++]!;
      requireValid(BigInt(part.frame) === next);
      next += BigInt(part.n);
      requireValid(next <= end);
    }
  };
  for (const { kind, at, session, data } of rows(events)) {
    requireValid(!ended && (previous === undefined) === (kind === "record"));
    previous ??= at;
    advance(at);
    requireValid(session === total);
    if (kind === "record" || kind === "resume") {
      requireValid(!active);
      next = at;
      active = true;
    } else if (kind === "pause" || kind === "stop" || kind === "abort") {
      if (kind === "abort")
        requireValid(index.status === "incomplete" && index.failure !== null && data === index.failure);
      ended = kind !== "pause";
      requireValid(ended || active);
      if (active) finishSpan(at);
      active = false;
    } else requireValid(["graph", "patch", "device", "clock", "emergency", "anomaly"].includes(kind));
  }
  const end = BigInt(index.sourceEnd);
  if (ended) requireValid(previous === end);
  else {
    requireValid(index.status !== "complete");
    advance(end);
    if (active) finishSpan(end);
  }
  requireValid(
    !mark &&
      cursor === parts.length &&
      (index.status === "complete" ? total === BigInt(index.frames) : total >= BigInt(index.frames)),
  );
}
