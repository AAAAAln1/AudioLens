import { CAPACITY, Mixer } from "./mix";
import { prepare } from "./kernel";
import { restore } from "./snapshot";
import { assertTake, header, SegmentSource, type Take } from "./segments";
import type { AudioSource } from "../audio/AudioSource";
import { replayVersion } from "./replayVersion";

export interface ReplayInput {
  dry(tap: number): Promise<AudioSource>;
  state(event: number): Promise<Float64Array>;
  progress?(frames: number): void;
}

/** 重放仅请求原始输入。暂停处的未采集区间不补零，下一次启动从其边界状态重建。 */
export async function rerender(
  t: Take,
  module: WebAssembly.Module,
  input: ReplayInput,
  tap: number,
  omit: number[] = [],
) {
  assertTake(t);
  if (!replayVersion(t)) throw Error("UNSUPPORTED");
  if (
    ![4, 5].includes(tap) ||
    !t.tracks.some((x) => x.tap === tap) ||
    omit.some((i) => !Number.isInteger(i) || t.events[i]?.kind !== "patch")
  )
    throw Error("INVALID_PARAM");
  const skip = new Set(omit),
    rate = t.rate,
    total = Number(t.frames);
  const mix = new Mixer(module, rate),
    params = t.initial.map((p) => ({ ...p }));
  const sources: (AudioSource | undefined)[] = new Array(4),
    blocks: Float32Array[][] = [[], [], [], []];
  const files: Blob[] = [];
  let active = false,
    edited = false,
    rendered = 0,
    cursor = 0n;
  mix.mask = t.mask;
  function set(i: number) {
    if (!mix.set(i, prepare(params[i]!, rate))) throw Error("INVALID_PARAM");
  }
  async function until(end: bigint) {
    if (end < cursor || end - cursor > BigInt(total - rendered)) throw Error("INCOMPLETE_SESSION");
    while (cursor < end) {
      const n = Math.min(rate, Number(end - cursor));
      const planes = await Promise.all(sources.map((src) => src?.read(rendered, n)));
      const pcm = new Float32Array(n * 2);
      for (let pos = 0; pos < n; pos += CAPACITY) {
        const len = Math.min(CAPACITY, n - pos);
        for (let i = 0; i < 4; i++) {
          if (!(t.mask & (1 << i))) continue;
          const pair = planes[i];
          if (pair?.length !== 2 || pair[0]?.length !== n || pair[1]?.length !== n) throw Error("INCOMPLETE_SESSION");
          blocks[i]![0] = pair[0].subarray(pos, pos + len);
          blocks[i]![1] = pair[1].subarray(pos, pos + len);
        }
        if (!mix.process(blocks, len)) throw Error("OVERLOAD");
        const channels = tap === 4 ? mix.strips[0]!.dsp.planes : mix.buses[2]!.planes,
          at = tap === 4 ? 2 : 4;
        for (let i = 0; i < len; i++) {
          const l = channels[at]![i]!,
            r = channels[at + 1]![i]!;
          if (!Number.isFinite(l) || !Number.isFinite(r)) throw Error("INCOMPLETE_SESSION");
          pcm[2 * (pos + i)] = l;
          pcm[2 * (pos + i) + 1] = r;
        }
      }
      files.push(new Blob([header(rate, n), pcm]));
      cursor += BigInt(n);
      rendered += n;
      input.progress?.(rendered);
    }
  }
  try {
    for (let i = 0; i < 4; i++)
      if (t.mask & (1 << i)) {
        const src = await input.dry(i);
        sources[i] = src;
        if (src.meta.channels !== 2 || src.meta.sampleRate !== rate || src.meta.totalSamples !== total)
          throw Error("INCOMPLETE_SESSION");
      }
    for (const [i, event] of t.events.entries()) {
      const frame = BigInt(event.frame);
      if (active) await until(frame);
      if (event.kind === "record") {
        // 首次删改后按有效录音帧拼接，暂停冻结 DSP。即使参数再次相同，也不能引回原图的历史。
        if (!edited) {
          for (let s = 0; s < 4; s++) mix.strips[s]!.prepared = prepare(params[s]!, rate);
          restore(mix, await input.state(i));
        }
        cursor = frame;
        active = true;
      } else if (event.kind === "patch") {
        if (skip.has(i)) {
          edited = true;
          continue;
        }
        Object.assign(params[event.channel]!, event.values);
        // 暂停期间的控制按原顺序在拼接点生效，不消费暂停期音频。
        set(event.channel);
      } else if (event.kind === "emergency") mix.emergency(!!event.muted);
      else active = false;
    }
    if (rendered !== total) throw Error("INCOMPLETE_SESSION");
    return new SegmentSource(files, rate, `${t.id}-render-${tap}`);
  } finally {
    for (const source of sources) source?.dispose();
  }
}
