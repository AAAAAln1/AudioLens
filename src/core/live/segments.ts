import { CAPACITY, TRACKS, type Packet } from "./mix";
import type { AudioSource, AudioSourceMeta } from "../audio/AudioSource";
import { checked, dictionary, type Patch } from "./parameters";
import lock from "../../../config/live-dsp.json";

export interface Span {
  frame: string;
  n: number;
}
export interface Segment extends Span {
  index: number;
  sha256: string;
  bytes: number;
  committed: true;
  sessionFrame?: string;
}
export interface Track {
  id: string;
  tap: number;
  latencyFrames: number;
  segments: Segment[];
  journal?: Segment[];
  sampleRate?: number;
  channelMap?: string[];
  epoch?: number;
  startFrame?: string;
  frameCount?: string;
}
export interface Take {
  version: 1 | 2;
  dspHash?: string;
  algorithm?: string;
  id: string;
  epoch: number;
  mask: number;
  rate: number;
  frames: string;
  initial: Patch[];
  monitor?: { scope: "headphones"; params: Patch };
  status: "open" | "complete" | "incomplete";
  tracks: Track[];
  gaps: Span[];
  events: { frame: string; kind: string; channel: number; values?: Patch; stateHash?: string; muted?: boolean }[];
}
export const ALGORITHM = "audiolens-mixer-v2";
export const isFrame = (v: string) =>
  typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 0xffffffffffffffffn;
export const isHash = (v: string) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const allSegments = (t: Track) => [...t.segments, ...(t.journal ?? [])];
export function segmentFrames(rate: number) {
  return Math.min(60 * rate, Math.floor((256 * 1024 * 1024 - 44) / 8));
}
export function createTake(id: string, rate: number, mask: number, epoch: number, initial: Patch[]): Take {
  if (
    !Number.isInteger(mask) ||
    mask < 1 ||
    mask > 15 ||
    ![44100, 48000, 96000].includes(rate) ||
    !/^take-[a-f\d-]{1,64}$/.test(id) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    !Array.isArray(initial) ||
    initial.length !== 4
  )
    throw Error("INVALID_PARAM");
  for (const p of initial) {
    if (Object.keys(checked(p, rate)).length !== dictionary.size) throw Error("INVALID_PARAM");
  }
  const tracks = TRACKS.flatMap((name, tap) =>
    tap === 5 || mask & (1 << (tap === 4 ? 0 : tap))
      ? [
          {
            id: name,
            tap,
            latencyFrames: tap === 5 ? 64 : 0,
            segments: [],
            journal: [],
            sampleRate: rate,
            channelMap: ["L", "R"],
            epoch,
            startFrame: "0",
            frameCount: "0",
          },
        ]
      : [],
  );
  return {
    version: 2,
    algorithm: ALGORITHM,
    dspHash: lock.sha256,
    id,
    rate,
    mask,
    epoch,
    initial,
    status: "open",
    frames: "0",
    tracks,
    gaps: [],
    events: [],
  };
}
/** 单声道输入在 Worklet 中等幅复制到左右。浮点样本原样保留，包括超出 0 dBFS 的值。 */
export function header(rate: number, frames: number) {
  if (
    ![44100, 48000, 96000].includes(rate) ||
    !Number.isSafeInteger(frames) ||
    frames <= 0 ||
    frames * 8 + 36 > 0xffffffff
  )
    throw Error("INVALID_PARAM");
  const h = new DataView(new ArrayBuffer(44));
  const text = (offset: number, v: string) => {
    for (let i = 0; i < v.length; i++) h.setUint8(offset + i, v.charCodeAt(i));
  };
  text(0, "RIFF");
  h.setUint32(4, 36 + 8 * frames, true);
  text(8, "WAVEfmt ");
  h.setUint32(16, 16, true);
  h.setUint16(20, 3, true);
  h.setUint16(22, 2, true);
  h.setUint32(24, rate, true);
  h.setUint32(28, rate * 8, true);
  h.setUint16(32, 8, true);
  h.setUint16(34, 32, true);
  text(36, "data");
  h.setUint32(40, 8 * frames, true);
  return h.buffer;
}
export function interleave(
  packet: Packet,
  track: number,
  into: Float32Array,
  offset: number,
  start = 0,
  count = packet.n,
) {
  if (start < 0 || count < 0 || start + count > packet.n || packet.n > CAPACITY || (offset + count) * 2 > into.length)
    throw Error("INVALID_PARAM");
  const base = track * 2 * CAPACITY + start;
  for (let i = 0; i < count; i++) {
    into[(offset + i) * 2] = packet.block[base + i]!;
    into[(offset + i) * 2 + 1] = packet.block[base + CAPACITY + i]!;
  }
}
export async function digest(data: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
export function checkEvent(take: Take, event: Take["events"][number]) {
  if (!isFrame(event.frame)) throw Error("INCOMPLETE_SESSION");
  if (event.kind === "patch") {
    if (
      !Number.isInteger(event.channel) ||
      event.channel < 0 ||
      event.channel > 3 ||
      !(take.mask & (1 << event.channel)) ||
      !event.values
    )
      throw Error("INCOMPLETE_SESSION");
    checked(event.values, take.rate);
  } else if (
    event.channel !== -1 ||
    !["record", "pause", "stop", "emergency"].includes(event.kind) ||
    (event.kind === "emergency" && typeof event.muted !== "boolean")
  )
    throw Error("INCOMPLETE_SESSION");
}
function intervals(take: Take) {
  const spans: { start: bigint; end?: bigint }[] = [];
  let last = 0n,
    active = false,
    closed = false;
  for (const event of take.events) {
    checkEvent(take, event);
    if (closed || (!spans.length && event.kind !== "record") || BigInt(event.frame) < last)
      throw Error("INCOMPLETE_SESSION");
    last = BigInt(event.frame);
    if (event.kind === "record") {
      if (active || !isHash(event.stateHash ?? "")) throw Error("INCOMPLETE_SESSION");
      spans.push({ start: last });
      active = true;
    } else if (event.kind === "pause" || event.kind === "stop") {
      if (!active && event.kind === "pause") throw Error("INCOMPLETE_SESSION");
      if (active) spans.at(-1)!.end = last;
      active = false;
      closed = event.kind === "stop";
    }
  }
  if (!spans.length || (take.status === "complete" && !closed)) throw Error("INCOMPLETE_SESSION");
  return spans.filter((span) => span.start !== span.end);
}
export function assertTake(take: Take) {
  if (
    ![1, 2].includes(take.version) ||
    !["complete", "incomplete", "open"].includes(take.status) ||
    !Number.isSafeInteger(take.epoch)
  )
    throw Error("UNSUPPORTED");
  const reference = createTake(take.id, take.rate, take.mask, take.epoch, take.initial);
  if (
    take.monitor !== undefined &&
    (take.monitor?.scope !== "headphones" ||
      Object.keys(checked(take.monitor.params, take.rate)).length !== dictionary.size)
  )
    throw Error("INCOMPLETE_SESSION");
  if (
    take.frames === "0" ||
    !isFrame(take.frames) ||
    BigInt(take.frames) > BigInt(Number.MAX_SAFE_INTEGER) ||
    !Array.isArray(take.gaps) ||
    !Array.isArray(take.events) ||
    !Array.isArray(take.tracks) ||
    take.gaps.some((g) => !isFrame(g.frame) || !Number.isSafeInteger(g.n) || g.n < 1) ||
    reference.tracks.length !== take.tracks.length ||
    (take.status === "complete" && take.gaps.length)
  )
    throw Error("INCOMPLETE_SESSION");
  const modern = take.version === 2;
  if (modern && (!isHash(take.dspHash ?? "") || take.algorithm !== ALGORITHM)) throw Error("UNSUPPORTED");
  const spans = modern ? intervals(take) : [];
  const firstSegments = allSegments(take.tracks[0]!);
  for (const [i, t] of take.tracks.entries()) {
    const ref = reference.tracks[i]!;
    if (t.id !== ref.id || t.tap !== ref.tap || t.latencyFrames !== ref.latencyFrames)
      throw Error("INCOMPLETE_SESSION");
    if (
      modern &&
      (t.sampleRate !== take.rate ||
        t.epoch !== take.epoch ||
        t.frameCount !== take.frames ||
        t.startFrame !== firstSegments[0]?.frame ||
        JSON.stringify(t.channelMap) !== '["L","R"]' ||
        !Array.isArray(t.journal) ||
        t.journal.length > 60 ||
        (take.status === "complete" && t.journal.length))
    )
      throw Error("INCOMPLETE_SESSION");
    let arc = 0,
      total = 0n,
      end = 0n;
    for (const [j, s] of allSegments(t).entries()) {
      const first = firstSegments[j];
      const part = j >= t.segments.length;
      if (
        s.index !== (part ? j - t.segments.length : j) ||
        t.segments.length !== take.tracks[0]!.segments.length ||
        s.committed !== true ||
        !Number.isSafeInteger(s.n) ||
        s.n <= 0 ||
        s.n > (part ? take.rate : segmentFrames(take.rate)) ||
        s.bytes !== 44 + s.n * 8 ||
        !isFrame(s.frame) ||
        (modern && s.sessionFrame !== String(total)) ||
        BigInt(s.frame) < end ||
        !isHash(s.sha256) ||
        s.frame !== first?.frame ||
        s.n !== first.n
      )
        throw Error("INCOMPLETE_SESSION");
      if (modern) {
        const span = spans[arc];
        if (!span || BigInt(s.frame) !== (end < span.start ? span.start : end)) throw Error("INCOMPLETE_SESSION");
        const until = BigInt(s.frame) + BigInt(s.n);
        if (span.end !== undefined && until > span.end) throw Error("INCOMPLETE_SESSION");
        if (span.end === until) arc++;
      }
      total += BigInt(s.n);
      end = BigInt(s.frame) + BigInt(s.n);
    }
    if (total.toString() !== take.frames || (modern && take.status === "complete" && arc !== spans.length))
      throw Error("INCOMPLETE_SESSION");
  }
}
export class SegmentSource implements AudioSource {
  readonly meta: AudioSourceMeta;
  private readonly starts: number[] = [];
  private closed = false;
  constructor(
    readonly chunks: readonly Blob[],
    rate: number,
    name: string,
  ) {
    let total = 0;
    for (const file of chunks) {
      if (file.size < 52 || (file.size - 44) % 8) throw Error("INCOMPLETE_SESSION");
      this.starts.push(total);
      total += (file.size - 44) / 8;
    }
    this.meta = { totalSamples: total, channels: 2, sampleRate: rate, name };
  }
  async read(startSample: number, count: number) {
    if (this.closed) return [];
    if (!Number.isFinite(startSample) || !Number.isFinite(count)) throw Error("INVALID_PARAM");
    const start = Math.max(0, Math.round(startSample)),
      n = Math.max(0, Math.min(this.meta.totalSamples - start, Math.round(count)));
    const l = new Float32Array(n),
      r = new Float32Array(n);
    let pos = 0;
    let lo = 0,
      hi = this.starts.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.starts[mid]! <= start) lo = mid;
      else hi = mid;
    }
    for (let i = lo; i < this.chunks.length && pos < n; i++) {
      const file = this.chunks[i]!,
        offset = start + pos - this.starts[i]!,
        size = Math.min(n - pos, (file.size - 44) / 8 - offset);
      if (size <= 0) continue;
      const pcm = new DataView(await file.slice(44 + 8 * offset, 44 + 8 * (offset + size)).arrayBuffer());
      for (let j = 0; j < size; j++) {
        l[pos] = pcm.getFloat32(j * 8, true);
        r[pos++] = pcm.getFloat32(j * 8 + 4, true);
      }
    }
    if (pos !== n) throw Error("INCOMPLETE_SESSION");
    return [l, r];
  }
  dispose() {
    this.closed = true;
  }
  volumes(limit = 0xffffffff - 36) {
    if (this.closed || !Number.isSafeInteger(limit) || limit < 8 || limit > 0xffffffff - 36)
      throw Error("INVALID_PARAM");
    const files: File[] = [];
    let size = 0,
      parts: Blob[] = [];
    const close = () => {
      if (size)
        files.push(
          new File(
            [header(this.meta.sampleRate, size / 8), ...parts],
            `${this.meta.name}-${String(files.length + 1).padStart(3, "0")}.wav`,
            { type: "audio/wav" },
          ),
        );
      size = 0;
      parts = [];
    };
    for (const file of this.chunks) {
      if (file.size - 44 > limit) throw Error("INVALID_PARAM");
      if (size + file.size - 44 > limit) close();
      parts.push(file.slice(44));
      size += file.size - 44;
    }
    close();
    return files;
  }
}
