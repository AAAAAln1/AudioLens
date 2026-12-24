import { filters, checked, type Patch } from "./parameters";
import type { BiquadCoefficients } from "../dsp/biquad";

interface Dsp {
  memory: WebAssembly.Memory;
  state_buffer(): number;
  state_words(): number;
  snapshot(handle: number, address: number): number;
  restore(handle: number, address: number): number;
  capacity(): number;
  create(rate: number): number;
  plane(handle: number, index: number): number;
  record_plane(handle: number, index: number): number;
  record_start(handle: number, address: number): number;
  record_stop(handle: number): void;
  params(handle: number, gain: number, level: number, width: number, pan: number, flags: number): number;
  dynamics(
    handle: number,
    gate: number,
    threshold: number,
    ratio: number,
    attack: number,
    release: number,
    noise: number,
    ess: number,
    makeup: number,
  ): number;
  filter(handle: number, index: number, b0: number, b1: number, b2: number, a1: number, a2: number): number;
  commit(handle: number, count: number): number;
  mute(handle: number, active: number): void;
  render(handle: number, n: number): number;
  latency(): number;
  fault_count(handle: number): bigint;
}
export interface Prepared {
  params: Patch;
  sections: BiquadCoefficients[];
  attack: number;
  release: number;
  hold: number;
  threshold: number;
  floor: number;
  target: number;
}
export function prepare(p: Patch, rate: number): Prepared {
  checked(p, rate);
  const sections = filters(p, rate);
  if (
    sections.length > 48 ||
    sections.some((c) => Object.values(c).some((x) => !Number.isFinite(x) || Math.abs(x) > 16))
  )
    throw Error("INVALID_PARAM");
  return {
    params: p,
    sections,
    attack: 1 - Math.exp(-1000 / (rate * p.duckAttack!)),
    release: 1 - Math.exp(-1000 / (rate * p.duckRelease!)),
    hold: Math.round((rate * p.hold!) / 1000),
    threshold: 10 ** (p.duckThreshold! / 20),
    floor: 10 ** (-p.duckDepth! / 20),
    target: 10 ** (p.target! / 20),
  };
}
export class LiveKernel {
  readonly api: Dsp;
  readonly handle: number;
  readonly planes: Float32Array[];
  readonly recordingPlanes: Float32Array[];
  private readonly state: Float64Array;
  constructor(module: WebAssembly.Module, rate: number) {
    this.api = new WebAssembly.Instance(module).exports as unknown as Dsp;
    this.handle = this.api.create(rate);
    const address = this.api.state_buffer();
    this.state = new Float64Array(this.api.memory.buffer, address, this.api.state_words());
    this.planes = Array.from(
      { length: 6 },
      (_, i) => new Float32Array(this.api.memory.buffer, this.api.plane(this.handle, i), this.api.capacity()),
    );
    this.recordingPlanes = Array.from(
      { length: 2 },
      (_, i) => new Float32Array(this.api.memory.buffer, this.api.record_plane(this.handle, i), this.api.capacity()),
    );
  }
  startRecording(into: Float64Array, at: number) {
    if (this.state.length !== STATE_WORDS || !this.api.record_start(this.handle, this.state.byteOffset)) return false;
    into.set(this.state, at);
    return true;
  }
  stopRecording() {
    this.api.record_stop(this.handle);
  }
  capture(into: Float64Array, at: number) {
    if (this.state.length !== STATE_WORDS || !this.api.snapshot(this.handle, this.state.byteOffset)) return false;
    into.set(this.state, at);
    return true;
  }
  restore(from: Float64Array, at: number) {
    if (this.state.length !== STATE_WORDS || from.length < at + STATE_WORDS) throw Error("INCOMPLETE_SESSION");
    this.state.set(from.subarray(at, at + STATE_WORDS));
    if (!this.api.restore(this.handle, this.state.byteOffset)) throw Error("INCOMPLETE_SESSION");
  }
  update({ params: p, sections }: Prepared) {
    const k = this.handle,
      a = this.api;
    for (let i = 0; i < sections.length; i++) {
      const c = sections[i]!;
      if (!a.filter(k, i, c.b0, c.b1, c.b2, c.a1, c.a2)) return false;
    }
    return !!(
      a.dynamics(
        k,
        p.gateOn ? p.gate! : 0,
        p.threshold!,
        p.compOn ? p.ratio! : 1,
        p.attack!,
        p.release!,
        p.noise!,
        p.essOn ? p.ess! : 0,
        p.compOn ? p.makeup! : 0,
      ) &&
      a.params(k, p["input.gainDb"]!, p.level!, p.width!, p.pan!, p.mute! + 2 * p.bypass!) &&
      a.commit(k, sections.length)
    );
  }
  run(n: number) {
    return this.api.render(this.handle, n);
  }
  emergency(on: boolean) {
    this.api.mute(this.handle, Number(on));
  }
}
export const STATE_WORDS = 1280;
