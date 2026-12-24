import { assertTake, digest, header, isFrame, SegmentSource, type Take } from "./segments";

export interface TakeContext {
  saved: Take | null;
  recentTakeId: string;
  epoch: number;
  rate: number;
}

export function locateTake(context: TakeContext, tap: number, frame: string) {
  const { saved: take, recentTakeId, epoch, rate } = context;
  if (!isFrame(frame) || !take) return { error: "missing" } as const;
  if (!recentTakeId || recentTakeId !== take.id) return { error: "project" } as const;
  if (take.epoch !== epoch || take.rate !== rate) return { error: "epoch" } as const;
  if (take.version !== 2) return { error: "missing" } as const;
  try {
    assertTake(take);
  } catch {
    return { error: "damaged" } as const;
  }
  if (take.status !== "complete") return { error: "damaged" } as const;
  const track = take.tracks.find((t) => t.tap === tap);
  if (!track) return { error: "missing" } as const;

  // 图时钟在暂停期间仍走动。先确定所在半开区间，再加轨道延迟，绝不跨暂停借帧。
  const at = BigInt(frame);
  let start: bigint | undefined;
  let paused = false;
  for (const event of take.events) {
    const boundary = BigInt(event.frame);
    if (event.kind === "record") {
      if (at < boundary) return { error: paused ? "paused" : "outside" } as const;
      start = boundary;
      paused = false;
    } else if (event.kind === "pause" || event.kind === "stop") {
      if (start === undefined) return { error: "damaged" } as const;
      if (at >= boundary) {
        paused = event.kind === "pause";
        continue;
      }
      if (paused) return { error: "paused" } as const;
      const aligned = at + BigInt(track.latencyFrames);
      if (aligned >= boundary) return { error: "delay" } as const;
      const segment = track.segments.find((s) => BigInt(s.frame) <= aligned && aligned < BigInt(s.frame) + BigInt(s.n));
      if (!segment) return { error: "missing" } as const;
      const offset = Number(aligned - BigInt(segment.frame));
      const position = Number(segment.sessionFrame) + offset;
      const before = Math.min(rate, Number(aligned - start));
      const after = Math.min(2 * rate, Number(boundary - aligned));
      return {
        take,
        track,
        frame,
        position,
        segment: segment.index,
        offset,
        from: position - before,
        count: before + after,
      };
    }
  }
  return { error: "outside" } as const;
}

export type TakeLocation = Extract<ReturnType<typeof locateTake>, { position: number }>;
type ReadFile = (...path: string[]) => Promise<Blob>;

/** 以本图录音完成时的索引为基准，只校验和读取试听涉及的 WAV，内存与录音总时长无关。 */
export async function readTakeClip(location: TakeLocation, read: ReadFile, signal: AbortSignal) {
  const { take, track, from, count } = location;
  function check() {
    if (signal.aborted) throw Error("CANCELLED");
  }
  async function match(name: string, expected: string) {
    check();
    const file = await read(name);
    if (file.size !== new TextEncoder().encode(expected).length || (await file.text()) !== expected)
      throw Error("INCOMPLETE_SESSION");
  }
  await match("session.json", JSON.stringify(take));
  await match("events.ndjson", take.events.map((e) => JSON.stringify(e) + "\n").join(""));
  await match(
    "checksums.json",
    JSON.stringify(take.tracks.map((t) => ({ id: t.id, sha256: t.segments.map((s) => s.sha256) }))),
  );
  await read("markers.ndjson");
  const chunks: Blob[] = [];
  let first = 0;
  for (const s of track.segments) {
    const base = Number(s.sessionFrame);
    if (base >= from + count) break;
    if (base + s.n <= from) continue;
    check();
    const file = await read("tracks", track.id, `${String(s.index).padStart(8, "0")}.wav`);
    if (file.size !== s.bytes) throw Error("INCOMPLETE_SESSION");
    const bytes = await file.arrayBuffer();
    const view = new Uint8Array(bytes, 0, 44);
    if (new Uint8Array(header(take.rate, s.n)).some((v, i) => v !== view[i]) || (await digest(bytes)) !== s.sha256)
      throw Error("INCOMPLETE_SESSION");
    if (!chunks.length) first = base;
    chunks.push(file);
  }
  check();
  const source = new SegmentSource(chunks, take.rate, track.id);
  try {
    const pcm = await source.read(from - first, count);
    check();
    if (pcm.length !== 2 || pcm.some((c) => c.length !== count || !c.every(Number.isFinite)))
      throw Error("INCOMPLETE_SESSION");
    return pcm;
  } finally {
    source.dispose();
  }
}
