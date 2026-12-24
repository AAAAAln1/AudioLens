import { LiveKernel, prepare, type Prepared } from "./kernel";
import { defaults } from "./parameters";

export const CAPACITY = 2048;
export const TRACKS = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"] as const;
export const PLANES = 16;
export const TRACK_NAMES = ["原声 1", "原声 2", "原声 3", "原声 4", "处理后人声", "录制混音"];
export interface Packet {
  type: "pcm";
  block: Float32Array;
  n: number;
  frame: number;
  mask: number;
  selected: number;
  record: boolean;
  skipped: number;
  peaks: Float32Array;
}
export function bufferPacket(): Packet {
  return {
    type: "pcm",
    block: new Float32Array(CAPACITY * PLANES),
    n: 0,
    frame: 0,
    mask: 0,
    selected: 0,
    record: false,
    skipped: 0,
    peaks: new Float32Array(4),
  };
}
class Strip {
  readonly dsp: LiveKernel;
  readonly before = [new Float32Array(CAPACITY), new Float32Array(CAPACITY)];
  readonly sends = [1, 1, 1];
  readonly delay = new Float32Array(64);
  position = 0;
  recording = false;
  preRoll = 0;
  prepared: Prepared;
  private startup: Prepared | undefined;
  duck = 1;
  hold = 0;
  average = 0;
  gain = 1;
  readonly speed: number;
  readonly smooth: number;
  constructor(module: WebAssembly.Module, rate: number) {
    this.dsp = new LiveKernel(module, rate);
    this.prepared = prepare(defaults(), rate);
    this.startup = this.prepared;
    this.speed = 1 - Math.exp(-1 / (rate * 0.4));
    this.smooth = 1 - Math.exp(-1 / (rate * 0.01));
  }
  configure(v: Prepared) {
    if (!this.dsp.update(v)) return false;
    // 仅新建实时通道按首组路由起步。重放会直接装入 prepared 和 v2 快照，不能覆盖其渐变进度。
    if (this.startup === this.prepared && !this.recording) {
      this.sends[0] = v.params.send0! / 100;
      this.sends[1] = v.params.send1! / 100;
      this.sends[2] = v.params.send2! / 100;
      this.startup = v;
    }
    this.prepared = v;
    return true;
  }
  process(input: Float32Array[] | undefined, n: number) {
    const a = this.dsp.planes,
      l = input?.[0],
      r = input?.[1] ?? l;
    for (let i = 0; i < n; i++) {
      a[0]![i] = l?.[i] ?? 0;
      a[1]![i] = r?.[i] ?? 0;
    }
    if (!this.dsp.run(n)) return false;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 2; c++) {
        this.before[c]![i] = this.delay[this.position]!;
        this.delay[this.position] = a[2 + c]![i]!;
        this.position = (this.position + 1) % 64;
      }
    }
    return true;
  }
  send(buses: LiveKernel[], side: Float32Array, n: number, solo: boolean) {
    const a = this.dsp.planes,
      cfg = this.prepared,
      p = cfg.params;
    // 独听排除立即生效，解除后沿用发送平滑。节目和录制不参与独听。
    const excluded = solo && !p.solo;
    if (excluded) this.sends[1] = 0;
    for (let i = 0; i < n; i++) {
      const power = (a[2]![i]! ** 2 + a[3]![i]! ** 2) * 0.5;
      // 预热和接源前的静音不消耗初始化机会，出声后始终按原曲线平滑。
      if (this.startup && power > 0) this.startup = undefined;
      if (power > 1e-10) this.average += (power - this.average) * this.speed;
      if (p.auto && !p.bypass && power > 1e-10 && this.average > 1e-7)
        this.gain += (Math.min(1.995262, cfg.target / Math.sqrt(this.average)) - this.gain) * this.speed;
      else if (!p.auto || p.bypass) this.gain += (1 - this.gain) * this.smooth;
      if (p.duck && !p.side && side[i]! > cfg.threshold) this.hold = cfg.hold + 1;
      const target = p.duck && this.hold > 0 ? cfg.floor : 1;
      if (this.hold > 0) this.hold--;
      this.duck += (target - this.duck) * (target < this.duck ? cfg.attack : cfg.release);
      for (let b = 0; b < 3; b++) {
        const goal = b === 1 && excluded ? 0 : b === 0 ? p.send0! / 100 : b === 1 ? p.send1! / 100 : p.send2! / 100;
        this.sends[b] = this.sends[b]! + (goal - this.sends[b]!) * this.smooth;
        const gain = this.sends[b]! * this.gain * this.duck;
        for (let c = 0; c < 2; c++) {
          const separate = b === 2 && this.recording;
          const sample =
            b !== 0 && p.pre
              ? p.mute || (separate && i < this.preRoll)
                ? 0
                : this.before[c]![i]!
              : separate
                ? this.dsp.recordingPlanes[c]![i]!
                : a[c + 4]![i]!;
          const dst = buses[b]!.planes[c]!;
          dst[i] = dst[i]! + gain * sample;
        }
      }
    }
    this.preRoll = Math.max(0, this.preRoll - n);
  }
}
/** 四路输入，节目、耳机和录音总线各自保留固定保护延迟。 */
export class Mixer {
  readonly strips: Strip[];
  readonly buses: LiveKernel[];
  readonly side = new Float32Array(CAPACITY);
  mask = 0;
  selected = 0;
  listening = -1;
  muted = false;
  constructor(module: WebAssembly.Module, rate: number) {
    this.strips = Array.from({ length: 4 }, () => new Strip(module, rate));
    this.buses = Array.from({ length: 3 }, () => new LiveKernel(module, rate));
  }
  set(index: number, v: Prepared) {
    return this.strips[index]?.configure(v) ?? false;
  }
  emergency(active: boolean) {
    this.muted = active;
    for (let i = 0; i < 3; i++) this.buses[i]!.emergency(active);
  }
  endRecording() {
    for (let i = 0; i < this.strips.length; i++) {
      const strip = this.strips[i]!;
      if (strip.recording) strip.dsp.stopRecording();
      strip.recording = false;
      strip.preRoll = 0;
    }
  }
  process(input: Float32Array[][], n: number) {
    if (n < 1 || n > CAPACITY) return false;
    this.side.fill(0, 0, n);
    for (let b = 0; b < 3; b++) for (let c = 0; c < 2; c++) this.buses[b]!.planes[c]!.fill(0, 0, n);
    let solo = false;
    for (let s = 0; s < 4; s++)
      if (this.mask & (1 << s)) {
        const strip = this.strips[s]!,
          p = strip.prepared.params;
        if (!strip.process(input[s], n)) return false;
        if (p.solo) solo = true;
        if (p.side && !p.mute)
          for (let i = 0; i < n; i++)
            this.side[i] = Math.max(
              this.side[i]!,
              Math.abs(strip.dsp.planes[2]![i]!),
              Math.abs(strip.dsp.planes[3]![i]!),
            );
      }
    for (let s = 0; s < 4; s++) if (this.mask & (1 << s)) this.strips[s]!.send(this.buses, this.side, n, solo);
    for (let b = 0; b < 3; b++) if (!this.buses[b]!.run(n)) return false;
    return true;
  }
  copy(packet: Packet, start: number, count: number) {
    for (let c = 0; c < PLANES; c++) {
      const src =
        c < 8
          ? this.strips[c >> 1]!.dsp.planes[c % 2]!
          : c < 10
            ? this.strips[0]!.dsp.planes[c - 6]!
            : c < 12
              ? this.buses[2]!.planes[c - 6]!
              : c < 14
                ? this.strips[this.selected]!.dsp.planes[c - 10]!
                : this.buses[0]!.planes[c - 10]!;
      const active = c >= 10 || this.mask & (1 << (c < 8 ? c >> 1 : 0));
      const offset = c * CAPACITY + packet.n;
      for (let i = 0; i < count; i++) packet.block[offset + i] = active ? src[start + i]! : 0;
      if (c < 8 && active)
        for (let i = 0; i < count; i++)
          packet.peaks[c >> 1] = Math.max(packet.peaks[c >> 1]!, Math.abs(src[start + i]!));
    }
    packet.n += count;
  }
}
