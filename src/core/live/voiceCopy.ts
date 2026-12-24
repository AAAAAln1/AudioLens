import type { AudioSource } from "../audio/AudioSource";
import { header, SegmentSource } from "./segments";

export const voiceNames = ["broadcast", "bright", "robot", "phone", "radio", "tape", "reverb", "stage"] as const;
export type VoicePreset = (typeof voiceNames)[number];
export interface VoiceOptions {
  preset: VoicePreset;
  semitones: number;
  formant: number;
  wet: number;
  decay: number;
  hz: number;
  depth: number;
  tail: boolean;
}

export function voicePreset(preset: VoicePreset): VoiceOptions {
  if (!voiceNames.includes(preset)) throw Error("INVALID_PARAM");
  return {
    preset,
    semitones: preset === "broadcast" ? -4 : 0,
    formant: 1,
    wet: preset === "reverb" ? 20 : preset === "stage" ? 35 : 100,
    decay: 1.2,
    hz: preset === "tape" ? 4 : 42,
    depth: preset === "tape" ? 0.12 : 1,
    tail: preset === "reverb" || preset === "stage",
  };
}

export function voiceLatency(p: VoiceOptions, rate: number) {
  return 32 + (p.semitones === 0 && p.formant === 1 ? 0 : rate === 96000 ? 4096 : 2048);
}

interface Effects {
  memory: WebAssembly.Memory;
  capacity(): number;
  fx_create(
    rate: number,
    index: number,
    semi: number,
    formant: number,
    wet: number,
    decay: number,
    hz: number,
    depth: number,
  ): number;
  fx_plane(id: number, channel: number): number;
  fx_render(id: number, frames: number): number;
  fx_latency(id: number): number;
  fx_tail(id: number): number;
}

/** 仅处理用户选定工程的第一路原声，按段读取，补偿实际算法延迟。 */
export async function voiceCopy(
  module: WebAssembly.Module,
  source: AudioSource,
  p: VoiceOptions,
  name: string,
  progress?: (frames: number) => void,
) {
  const { sampleRate: rate, totalSamples: total, channels } = source.meta;
  const values = [p.semitones, p.formant, p.wet, p.decay, p.hz, p.depth];
  if (
    !voiceNames.includes(p.preset) ||
    !values.every(Number.isFinite) ||
    typeof p.tail !== "boolean" ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    channels !== 2 ||
    ![44100, 48000, 96000].includes(rate)
  )
    throw Error("INVALID_PARAM");
  const fx = new WebAssembly.Instance(module).exports as unknown as Effects;
  const id = fx.fx_create(rate, voiceNames.indexOf(p.preset), p.semitones, p.formant, p.wet, p.decay, p.hz, p.depth);
  if (!id) throw Error("INVALID_PARAM");
  const latency = fx.fx_latency(id),
    size = fx.capacity();
  if (latency !== voiceLatency(p, rate) || size !== 2048) throw Error("UNSUPPORTED");
  const plane = (index: number) => new Float32Array(fx.memory.buffer, fx.fx_plane(id, index), size);
  const l = plane(0),
    r = plane(1);
  const parts: Blob[] = [];
  const buffer = new Float32Array(rate * 2);
  let count = 0,
    output = 0,
    input = 0;
  function flush() {
    if (count) parts.push(new Blob([header(rate, count), buffer.subarray(0, count * 2)]));
    count = 0;
  }
  function block(n: number) {
    if (!fx.fx_render(id, n)) throw Error("INCOMPLETE_SESSION");
    for (let i = Math.max(0, latency - input); i < n; i++) {
      if (!Number.isFinite(l[i]) || !Number.isFinite(r[i])) throw Error("INCOMPLETE_SESSION");
      buffer[count * 2] = l[i]!;
      buffer[count * 2 + 1] = r[i]!;
      output++;
      if (++count === rate) flush();
    }
    input += n;
  }
  while (input < total) {
    const amount = Math.min(rate, total - input);
    const [a, b] = await source.read(input, amount);
    if (a?.length !== amount || b?.length !== amount) throw Error("INCOMPLETE_SESSION");
    for (let pos = 0; pos < amount; pos += size) {
      const n = Math.min(size, amount - pos);
      l.set(a.subarray(pos, pos + n));
      r.set(b.subarray(pos, pos + n));
      block(n);
    }
    progress?.(input);
  }
  // 尾音预算只在停源边界读取一次，不能在排空循环中重置。
  const tail = p.tail ? fx.fx_tail(id) : 0;
  for (let left = latency + tail; left > 0; left -= size) {
    l.fill(0);
    r.fill(0);
    block(Math.min(size, left));
  }
  flush();
  if (output !== total + tail) throw Error("INCOMPLETE_SESSION");
  return new SegmentSource(parts, rate, `${name}-${p.preset}`);
}
