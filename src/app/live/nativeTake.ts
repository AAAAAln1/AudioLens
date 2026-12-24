import { allSegments, digest, header, SegmentSource } from "../../core/live/segments";
import { parseNativeIndex, requireValid, validateTimeline, type NativeTrack } from "../../core/live/nativeTakeIndex";

export interface NativeTakeView {
  id: string;
  status: "complete" | "incomplete";
  tracks: { id: string; sampleRate: number; frames: string; latencyFrames: number }[];
  volumes(id: string, signal: AbortSignal): Promise<File[]>;
  compare?: (signal: AbortSignal) => Promise<File>;
}

const metadataLimit = 128 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function file(dir: FileSystemDirectoryHandle, name: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const handle = await dir.getFileHandle(name);
  signal.throwIfAborted();
  return handle.getFile();
}

async function optionalText(dir: FileSystemDirectoryHandle, name: string, signal: AbortSignal) {
  try {
    const blob = await file(dir, name, signal);
    requireValid(blob.size <= metadataLimit);
    const bytes = await blob.arrayBuffer();
    signal.throwIfAborted();
    return decoder.decode(bytes);
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof TypeError ||
      (error instanceof Error && ["NotFoundError", "NotReadableError"].includes(error.name))
    )
      return undefined;
    throw error;
  }
}

async function readLog(
  dir: FileSystemDirectoryHandle,
  name: string,
  info: { bytes: number; sha256: string },
  closed: boolean,
  signal: AbortSignal,
) {
  const blob = await file(dir, name, signal);
  requireValid(info.bytes <= metadataLimit && (closed ? blob.size === info.bytes : blob.size >= info.bytes));
  const bytes = await blob.slice(0, info.bytes).arrayBuffer();
  signal.throwIfAborted();
  requireValid(bytes.byteLength === info.bytes && (await digest(bytes)) === info.sha256);
  signal.throwIfAborted();
  return decoder.decode(bytes);
}

interface ComparisonWindow {
  start: number;
  frames: number;
  audible: boolean;
}

// 按事件逐段推进，即使暂停和恢复落在同一图帧也不能拼接。
function* spans(events: string, latency: number) {
  let begin = 0;
  for (let pos = 0; pos < events.length; ) {
    const end = events.indexOf("\n", pos);
    const { kind, sessionFrame } = JSON.parse(events.slice(pos, end));
    pos = end + 1;
    if (kind === "record" || kind === "resume") begin = Number(sessionFrame);
    if (kind !== "pause" && kind !== "stop") continue;
    const stop = Number(sessionFrame);
    if (stop - begin > latency) yield { begin, stop, available: stop - begin - latency };
    begin = stop;
  }
}

// 在校验时记录任一声道首次达到 -60 dBFS 的帧，命中后仍须校验剩余 PCM。
function validatePcm(samples: DataView, from: number, until: number) {
  let onset = -1;
  for (let pos = 44; pos < samples.byteLength; pos += 4) {
    const value = samples.getFloat32(pos, true);
    requireValid(Number.isFinite(value));
    if (pos < until && pos >= from && Math.abs(value) >= 0.001 && onset < 0) onset = Math.floor((pos - 44) / 8);
  }
  return onset;
}

async function readTrack(
  dir: FileSystemDirectoryHandle,
  track: NativeTrack,
  signal: AbortSignal,
  clip?: { start: number; samples: Float32Array },
  search?: { events: string; latency: number; window: ComparisonWindow },
) {
  signal.throwIfAborted();
  const intervals = search && spans(search.events, search.latency);
  let span = intervals?.next().value;
  const root = await dir.getDirectoryHandle("tracks");
  const folder = await root.getDirectoryHandle(track.id);
  const files: File[] = [];
  let copied = 0;
  for (const [i, part] of allSegments(track).entries()) {
    const first = Number(part.sessionFrame);
    if (clip && first + part.n <= clip.start) continue;
    const base = String(Math.min(i, track.segments.length)).padStart(8, "0");
    const suffix = i < track.segments.length ? "" : `.${part.index}.part`;
    const wav = await file(folder, `${base}.wav${suffix}`, signal);
    requireValid(wav.size === part.bytes);
    // 单次只物化一个受限分段。分卷使用同一已校验文件快照，不重新按路径抓取数据。
    const bytes = await wav.arrayBuffer();
    signal.throwIfAborted();
    requireValid(bytes.byteLength === part.bytes && (await digest(bytes)) === part.sha256);
    signal.throwIfAborted();
    const actual = new Uint8Array(bytes, 0, 44);
    requireValid(new Uint8Array(header(track.sampleRate, part.n)).every((v, j) => actual[j] === v));
    const samples = new DataView(bytes);
    // 时间线已保证每个文件只属于一个录音区间。只在两轨补偿后共有的帧中寻找起音。
    while (span && first >= span.stop) span = intervals?.next().value;
    const baseFrame = first - track.latencyFrames;
    const from = span ? 44 + (span.begin - baseFrame) * 8 : bytes.byteLength;
    const until = span ? 44 + (span.begin + span.available - baseFrame) * 8 : 0;
    const onset = validatePcm(samples, from, until);
    if (search && span) {
      const frames = Math.min(span.available, track.sampleRate * 6);
      if (onset >= 0) {
        // 起音前保留 250ms，靠近尾部时向前移，始终限制在本次录音区间内。
        const preferred = baseFrame + onset - track.sampleRate / 4;
        const latest = span.begin + span.available - frames;
        search.window.start = Math.max(span.begin, Math.min(preferred, latest));
        search.window.frames = frames;
        search.window.audible = true;
        span = undefined;
      } else if (frames > search.window.frames) {
        // 全静音时仍按原规则返回真实录音。
        search.window.start = span.begin;
        search.window.frames = frames;
      }
    }
    if (!clip) files.push(wav);
    else {
      // 只从本次复验过的字节截取，跨文件时不保留前一段的 PCM。
      const offset = Math.max(0, clip.start - first) * 2;
      const count = Math.min(part.n * 2 - offset, clip.samples.length - copied);
      for (let j = 0; j < count; j++) clip.samples[copied++] = samples.getFloat32(44 + (offset + j) * 4, true);
      if (copied === clip.samples.length) break;
    }
  }
  signal.throwIfAborted();
  if (clip) requireValid(copied === clip.samples.length);
  return files;
}

function comparison(
  dir: FileSystemDirectoryHandle,
  input: NativeTrack,
  mix: NativeTrack,
  { start, frames }: ComparisonWindow,
) {
  if (!frames) return;
  const rate = mix.sampleRate;
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const total = frames * 2 + rate / 2;
    const pcm = new Float32Array(total * 2);
    const a = pcm.subarray(0, frames * 2);
    const b = pcm.subarray((frames + rate / 2) * 2);
    await readTrack(dir, input, signal, { start: start + input.latencyFrames, samples: a });
    await readTrack(dir, mix, signal, { start: start + mix.latencyFrames, samples: b });
    // 共用峰值上限，只衰减不放大。两端使用相同的 5ms 淡变，保留相对响度。
    let peak = 0.9;
    for (const value of pcm) peak = Math.max(peak, Math.abs(value));
    const gain = 0.9 / peak;
    const fade = Math.min(Math.round(rate * 0.005), Math.floor((frames - 1) / 2));
    for (let i = 0; i < frames; i++) {
      const scale = fade ? (gain * Math.min(i, frames - 1 - i, fade)) / fade : gain;
      for (let j = i * 2; j < i * 2 + 2; j++) {
        a[j] = a[j]! * scale;
        b[j] = b[j]! * scale;
      }
    }
    signal.throwIfAborted();
    return new File([header(rate, total), pcm], `${dir.name}-comparison.wav`, { type: "audio/wav" });
  };
}

async function faulted(dir: FileSystemDirectoryHandle) {
  try {
    await dir.getFileHandle("fault.json");
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "NotFoundError") return false;
    throw error;
  }
}

/** 只消费用户选中的单个 take；恢复副本先发布，冲突时不提升为完整录音。 */
export async function openNativeTake(dir: FileSystemDirectoryHandle, signal: AbortSignal): Promise<NativeTakeView> {
  const backup = await optionalText(dir, "recovery.json", signal);
  const primary = await optionalText(dir, "session.json", signal);
  const checksums = await optionalText(dir, "checksums.json", signal);
  const candidates = new Set([backup, primary]);
  let failure: unknown = Error("INCOMPLETE_SESSION");
  for (const text of candidates) {
    if (text === undefined) continue;
    try {
      const parsed = await parseNativeIndex(text, dir.name);
      const { index, tracks } = parsed;
      const closed = index.status === "complete";
      const events = await readLog(dir, "events.ndjson", index.events, closed, signal);
      const markers = await readLog(dir, "markers.ndjson", index.markers, closed, signal);
      validateTimeline(index, events, markers);
      // 索引已校验轨序，图时钟的 aligned1/raw1 在 mix 之前，独立采集的 source 不参与选段。
      const input = index.tracks[0]!;
      const mix = index.tracks[index.tracks.length - 1]!;
      const window = { start: 0, frames: 0, audible: false };
      const search = { events, latency: Math.max(input.latencyFrames, mix.latencyFrames), window };
      for (const track of tracks) {
        const locate = closed && (track === input || (track === mix && !window.audible));
        await readTrack(dir, track, signal, undefined, locate ? search : undefined);
      }
      const complete = closed && backup === primary && checksums === parsed.checksums && !(await faulted(dir));
      signal.throwIfAborted();
      const compare = complete && comparison(dir, input, mix, window);
      return {
        ...(compare ? { compare } : {}),
        id: index.id,
        status: complete ? "complete" : "incomplete",
        tracks: tracks.map(({ id, sampleRate, frameCount, latencyFrames }) => ({
          id,
          sampleRate,
          frames: frameCount,
          latencyFrames,
        })),
        async volumes(id, signal) {
          signal.throwIfAborted();
          const track = tracks.find((entry) => entry.id === id);
          if (!track || track.frameCount === "0") throw Error("INVALID_PARAM");
          const chunks = await readTrack(dir, track, signal);
          return new SegmentSource(chunks, track.sampleRate, `${index.id}-${track.id}`).volumes();
        },
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && (error.message === "UNSUPPORTED" || error.name === "NotAllowedError")) throw error;
      failure = error;
    }
  }
  throw failure;
}
