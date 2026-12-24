import {
  SegmentSource,
  assertTake,
  checkEvent,
  digest,
  header,
  interleave,
  allSegments,
  segmentFrames,
  type Take,
  type Track,
  type Segment,
} from "../../core/live/segments";
import { MIX_WORDS } from "../../core/live/snapshot";
import { CAPACITY, type Packet } from "../../core/live/mix";

type Dir = FileSystemDirectoryHandle;
export async function storage(parent?: Dir) {
  const base = parent ?? (await navigator.storage.getDirectory());
  return base.getDirectoryHandle("AudioLens-Live", { create: true });
}
async function write(dir: Dir, name: string, bytes: Blob | string) {
  const file = await dir.getFileHandle(name, { create: true });
  const io = await file.createWritable();
  try {
    await io.write(bytes);
    await io.close();
  } catch (e) {
    await io.abort().catch(() => undefined);
    throw e;
  }
}
const open = async (dir: Dir, name: string) => (await dir.getFileHandle(name)).getFile();
const segmentName = (index: number) => String(index).padStart(8, "0") + ".wav";
const partName = (index: number, part: number) => `${segmentName(index)}.${part}.part`;
const stateName = (index: number) => `state-${index}.bin`;
const eventLines = (t: Take) => t.events.map((e) => JSON.stringify(e) + "\n").join("");
const checksumText = (t: Take) =>
  JSON.stringify(t.tracks.map((track) => ({ id: track.id, sha256: allSegments(track).map((s) => s.sha256) })));
function fileName(t: Track, i: number) {
  return i < t.segments.length ? segmentName(i) : partName(t.segments.length, i - t.segments.length);
}
async function checkedFile(dir: Dir, name: string, s: Segment, rate: number) {
  const file = await open(dir, name);
  if (file.size !== s.bytes) throw Error("INCOMPLETE_SESSION");
  const bytes = await file.arrayBuffer(),
    view = new Uint8Array(bytes, 0, 44);
  if (new Uint8Array(header(rate, s.n)).some((v, i) => v !== view[i]) || (await digest(bytes)) !== s.sha256)
    throw Error("INCOMPLETE_SESSION");
  return file;
}
async function directory(root: Dir, t: Take, create = false) {
  if (!/^take-[a-f\d-]+$/.test(t.id)) throw Error("INVALID_PARAM");
  return root.getDirectoryHandle(t.id, { create });
}
export async function listTakes(root: Dir) {
  const takes: Take[] = [],
    damaged: string[] = [];
  const entries = root as Dir & { keys(): AsyncIterable<string> };
  for await (const id of entries.keys())
    if (/^take-[a-f\d-]+$/.test(id)) {
      try {
        const dir = await root.getDirectoryHandle(id);
        const take: Take = JSON.parse(await (await open(dir, "session.json")).text());
        assertTake(take);
        if (take.id !== id) throw Error("INCOMPLETE_SESSION");
        if (take.status === "complete" && take.version === 2) {
          if (
            (await (await open(dir, "events.ndjson")).text()) !== eventLines(take) ||
            (await (await open(dir, "checksums.json")).text()) !== checksumText(take)
          )
            throw Error("INCOMPLETE_SESSION");
          await open(dir, "markers.ndjson");
        }
        for (const [index, event] of take.events.entries()) if (event.stateHash) await readState(root, take, index);
        for (const track of take.tracks) (await reopen(root, take, track.tap)).dispose();
        if (take.status === "open") take.status = "incomplete";
        takes.push(take);
      } catch {
        damaged.push(id);
      }
    }
  return { takes, damaged };
}
export async function readState(root: Dir, take: Take, index: number) {
  const event = take.events[index];
  if (event?.kind !== "record" || !event.stateHash) throw Error("INCOMPLETE_SESSION");
  const f = await open(await directory(root, take), stateName(index));
  if (f.size !== MIX_WORDS * 8) throw Error("INCOMPLETE_SESSION");
  const data = await f.arrayBuffer();
  if ((await digest(data)) !== event.stateHash) throw Error("INCOMPLETE_SESSION");
  return new Float64Array(data);
}
/** 回读按段校验，拼接 Blob 切片交给既有分块 WAV 导入路径。 */
export async function reopen(root: Dir, take: Take, tap: number) {
  assertTake(take);
  const track = take.tracks.find((t) => t.tap === tap);
  if (!track) throw Error("INVALID_PARAM");
  const dir = await (await (await directory(root, take)).getDirectoryHandle("tracks")).getDirectoryHandle(track.id);
  const chunks: File[] = [];
  for (const [i, s] of allSegments(track).entries())
    chunks.push(await checkedFile(dir, fileName(track, i), s, take.rate));
  return new SegmentSource(chunks, take.rate, `${take.id}-${track.id}`);
}
export async function exportProject(root: Dir, take: Take, target: Dir) {
  assertTake(take);
  const src = await directory(root, take),
    copy = { ...take, id: `take-${crypto.randomUUID()}` },
    dest = await target.getDirectoryHandle(copy.id, { create: true });
  const tracks = await dest.getDirectoryHandle("tracks", { create: true });
  for (const track of take.tracks) {
    const dir = await tracks.getDirectoryHandle(track.id, { create: true });
    const source = await reopen(root, take, track.tap);
    for (const [i, f] of source.chunks.entries()) await write(dir, fileName(track, i), f);
  }
  for (const [index, event] of take.events.entries())
    if (event.stateHash) {
      const state = await readState(root, take, index);
      await write(dest, stateName(index), new Blob([state]));
    }
  await write(dest, "markers.ndjson", await open(src, "markers.ndjson"));
  await write(dest, "events.ndjson", eventLines(copy));
  await write(dest, "checksums.json", checksumText(copy));
  await write(dest, "session.json", JSON.stringify(copy));
  return copy;
}
export class Writer {
  private buffers: Float32Array[];
  private n = 0;
  private frame = 0;
  private expected: number | undefined;
  private failed = false;
  private dir!: Dir;
  private tracks: Dir[] = [];
  constructor(readonly take: Take) {
    if (take.version !== 2 || take.frames !== "0" || take.status !== "open") throw Error("INVALID_PARAM");
    this.buffers = take.tracks.map(() => new Float32Array(take.rate * 2));
  }
  async start(root: Dir) {
    try {
      await directory(root, this.take);
      throw Error("DEVICE_BUSY");
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "NotFoundError")) throw e;
    }
    this.dir = await directory(root, this.take, true);
    const tracks = await this.dir.getDirectoryHandle("tracks", { create: true });
    this.tracks = await Promise.all(this.take.tracks.map((t) => tracks.getDirectoryHandle(t.id, { create: true })));
    await write(this.dir, "markers.ndjson", "");
    await this.checkpoint();
  }
  private checkPosition(frame: number, starting = false) {
    const last = this.take.events.at(-1);
    if (
      this.failed ||
      this.take.status !== "open" ||
      this.take.gaps.length ||
      last?.kind === "stop" ||
      (!last && !starting) ||
      !Number.isSafeInteger(frame) ||
      frame < 0 ||
      (last && BigInt(frame) < BigInt(last.frame)) ||
      (this.expected !== undefined && frame !== this.expected)
    )
      throw Error("INCOMPLETE_SESSION");
  }
  control(event: Take["events"][number]) {
    if (event.kind !== "patch" && event.kind !== "emergency") throw Error("INCOMPLETE_SESSION");
    checkEvent(this.take, event);
    this.checkPosition(Number(event.frame));
    this.take.events.push(structuredClone(event));
  }
  gap(frame: number, n: number) {
    this.checkPosition(frame);
    if (this.expected === undefined || !Number.isSafeInteger(n) || n < 1) throw Error("INCOMPLETE_SESSION");
    this.take.gaps.push({ frame: String(frame), n });
  }
  async begin(frame: number, state: Float64Array) {
    this.checkPosition(frame, true);
    if (this.expected !== undefined || state.length !== MIX_WORDS) throw Error("INVALID_PARAM");
    const name = stateName(this.take.events.length);
    const file = new Blob([state]);
    const stateHash = await digest(await file.arrayBuffer());
    await write(this.dir, name, file);
    this.take.events.push({ kind: "record", frame: String(frame), channel: -1, stateHash });
    this.expected = frame;
  }
  async push(packet: Packet) {
    if (this.failed || this.take.status !== "open" || this.take.gaps.length) throw Error("WRITE_STALL");
    if (
      this.expected === undefined ||
      packet.frame !== this.expected ||
      packet.mask !== this.take.mask ||
      !Number.isSafeInteger(packet.frame + packet.n) ||
      !Number.isSafeInteger(packet.n) ||
      packet.n < 1 ||
      packet.n > CAPACITY
    ) {
      if (this.expected !== undefined && packet.frame > this.expected)
        this.gap(this.expected, packet.frame - this.expected);
      throw Error("INCOMPLETE_SESSION");
    }
    let pos = 0;
    while (pos < packet.n) {
      if (!this.n) this.frame = packet.frame + pos;
      const count = Math.min(packet.n - pos, this.take.rate - this.n);
      for (const [i, track] of this.take.tracks.entries())
        interleave(packet, track.tap, this.buffers[i]!, this.n, pos, count);
      this.n += count;
      pos += count;
      this.expected += count;
      if (this.n === this.take.rate) await this.commitPart();
    }
  }
  private async commitPart() {
    if (!this.n) return;
    const t = this.take,
      first = t.tracks[0]!,
      n = this.n,
      index = first.journal!.length;
    const fileName = partName(first.segments.length, index);
    const segments = await Promise.all(
      this.buffers.map(async (data, i) => {
        const file = new Blob([header(t.rate, n), data.subarray(0, n * 2)]);
        const sha256 = await digest(await file.arrayBuffer());
        await write(this.tracks[i]!, fileName, file);
        return {
          n,
          frame: String(this.frame),
          sessionFrame: t.frames,
          index,
          bytes: file.size,
          sha256,
          committed: true as const,
        };
      }),
    );
    const next = String(BigInt(t.frames) + BigInt(n));
    for (const [i, s] of segments.entries()) {
      const tr = t.tracks[i]!;
      if (t.frames === "0") tr.startFrame = s.frame;
      tr.frameCount = next;
      tr.journal!.push(s);
    }
    t.frames = next;
    this.n = 0;
    await this.checkpoint();
    if (first.journal!.reduce((v, s) => v + s.n, 0) >= segmentFrames(t.rate)) await this.seal();
  }
  private async seal() {
    const t = this.take,
      first = t.tracks[0]!,
      count = first.journal!.length,
      index = first.segments.length;
    if (!count) return;
    // 文件系统没有跨文件原子替换。整段经回读确认前，旧索引和全部临时片均保持可读。
    const sealed: Segment[] = [];
    for (const [i, track] of t.tracks.entries()) {
      const dir = this.tracks[i]!,
        parts = track.journal!,
        start = parts[0]!;
      const n = parts.reduce((v, s) => v + s.n, 0);
      const audio: Blob[] = [];
      for (const part of parts)
        audio.push((await checkedFile(dir, partName(index, part.index), part, t.rate)).slice(44));
      const wav = new Blob([header(t.rate, n), ...audio]);
      const segment = { ...start, index, n, bytes: wav.size, sha256: await digest(await wav.arrayBuffer()) };
      await write(dir, segmentName(index), wav);
      await checkedFile(dir, segmentName(index), segment, t.rate);
      sealed.push(segment);
    }
    for (const [i, track] of t.tracks.entries()) {
      track.segments.push(sealed[i]!);
      track.journal = [];
    }
    await this.checkpoint();
    for (let part = 0; part < count; part++)
      await Promise.all(this.tracks.map((dir) => dir.removeEntry(partName(index, part)).catch(() => undefined)));
  }
  private async flush() {
    await this.commitPart();
    await this.seal();
    this.expected = undefined;
  }
  async boundary(kind: "pause" | "stop", frame: number) {
    this.checkPosition(frame);
    if ((kind !== "pause" && kind !== "stop") || (kind === "pause" && this.expected === undefined))
      throw Error("INCOMPLETE_SESSION");
    this.take.events.push({ kind, frame: String(frame), channel: -1 });
    await this.flush();
  }
  private async checkpoint() {
    const t = this.take;
    try {
      if (t.status !== "open" || !t.events.length) {
        await write(this.dir, "events.ndjson", eventLines(t));
        await write(this.dir, "checksums.json", checksumText(t));
      }
      await write(this.dir, "session.json", JSON.stringify(t));
    } catch (e) {
      this.failed = true;
      throw e;
    }
  }
  async close(failed = false) {
    if (this.failed || this.take.status !== "open") throw Error("WRITE_STALL");
    // 缺口只提交连续前缀，不为丢失区间补零或伪造正常停止。
    if (failed || this.take.gaps.length) await this.commitPart();
    else if (this.expected !== undefined) await this.boundary("stop", this.expected);
    this.take.status =
      failed || this.take.frames === "0" || this.take.gaps.length || this.take.events.at(-1)?.kind !== "stop"
        ? "incomplete"
        : "complete";
    if (this.take.frames !== "0") assertTake(this.take);
    await this.checkpoint();
    return this.take;
  }
}
