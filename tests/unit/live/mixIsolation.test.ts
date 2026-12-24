import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prepare } from "../../../src/core/live/kernel";
import { bufferPacket, CAPACITY, Mixer } from "../../../src/core/live/mix";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import { capture, MIX_WORDS, restore } from "../../../src/core/live/snapshot";

const wasm = new WebAssembly.Module(readFileSync("src/workers/live/audiolens_live.wasm"));
const legacy = new WebAssembly.Module(readFileSync("src/workers/live/audiolens_v2_legacy.wasm"));
const frequencies = [317, 613, 997, 1511];
const amplitude = 10 ** (-24 / 20);
const leakage = 10 ** (-90 / 20);
const rate = 48000;

function tones(hz = rate) {
  return frequencies.map((f) => {
    const left = Float32Array.from({ length: CAPACITY }, (_, i) => amplitude * Math.cos((2 * Math.PI * f * i) / hz));
    return [left, left.map((x) => -x)];
  });
}

function set(m: Mixer, channel: number, patch: Patch, hz = rate) {
  expect(m.set(channel, prepare({ ...defaults(), ...patch }, hz))).toBe(true);
}

function error(samples: Float32Array, n: number, expected: (i: number) => number) {
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(samples[i]! - expected(i)));
  return peak;
}

describe("W T05 数字总线隔离", () => {
  for (const hz of [44100, 48000])
    for (const pre of [0, 1])
      it(`${hz} Hz，推${pre ? "前" : "后"}四路逐格发送，首帧起检查增益和泄漏`, () => {
        const inputs = tones(hz);
        let worst = 0;
        let gainError = 0;
        for (let route = 0; route < 4; route++) {
          const m = new Mixer(wasm, hz);
          m.mask = 15;
          // 与生产 Worklet 相同，配置前先空跑一帧。
          expect(m.process([], 1)).toBe(true);
          for (let s = 0; s < 4; s++)
            set(
              m,
              s,
              {
                pre,
                send0: s === route ? 50 : 0,
                send1: s === (route + 1) % 4 ? 75 : 0,
                send2: s === (route + 2) % 4 ? 100 : 0,
              },
              hz,
            );
          let start = 0;
          for (const n of [1, 127, 240, 17, 480, 513]) {
            expect(
              m.process(
                inputs.map((pair) => pair.map((x) => x.subarray(start, start + n))),
                n,
              ),
            ).toBe(true);
            for (const [bus, gain] of [0.5, 0.75, 1].entries()) {
              for (const c of [0, 1]) {
                const ref = inputs[(route + bus) % 4]![c]!;
                const out = m.buses[bus]!.planes[4 + c]!;
                // 通道和总线保护各延迟 32 帧。对齐后扣除唯一合法发送，检查全部残差。
                worst = Math.max(
                  worst,
                  error(out, n, (i) => gain * (ref[start + i - 64] ?? 0)),
                );
                if (start <= 64 && start + n > 64)
                  gainError = Math.max(
                    gainError,
                    Math.abs(20 * Math.log10(Math.abs(out[64 - start]! / ref[0]!) / gain)),
                  );
              }
            }
            start += n;
          }
        }
        expect(worst).toBeLessThanOrEqual(leakage);
        expect(gainError).toBeLessThanOrEqual(0.3);
      });

  it.each([0, 1])("推子降低 12 dB，关闭录制发送，验证首块和快照重放，pre=%i", (pre) => {
    const live = new Mixer(wasm, rate);
    const replay = new Mixer(wasm, rate);
    const inputs = tones();
    live.mask = replay.mask = 1;
    const patch = { pre, level: -12, send2: 0 };
    set(live, 0, patch);
    const state = new Float64Array(MIX_WORDS);
    expect(capture(live, state)).toBe(true);
    replay.strips[0]!.prepared = prepare({ ...defaults(), ...patch }, rate);
    restore(replay, state);
    for (const m of [live, replay]) {
      expect(m.process(inputs, 128)).toBe(true);
      for (const c of [0, 1]) {
        const ref = (i: number) => inputs[0]![c]![i - 64] ?? 0;
        const post = (i: number) => ref(i) * 10 ** (-12 / 20);
        expect(error(m.buses[0]!.planes[c + 4]!, 128, post)).toBeLessThanOrEqual(leakage);
        expect(error(m.buses[1]!.planes[c + 4]!, 128, pre ? ref : post)).toBeLessThanOrEqual(leakage);
        expect(error(m.buses[2]!.planes[c + 4]!, 128, () => 0)).toBeLessThanOrEqual(1e-5);
      }
    }
  });

  it.each([0, 1])("独听首块仅耳机隔离，节目和录制保留完整混音，pre=%i", (pre) => {
    const m = new Mixer(wasm, rate);
    const inputs = tones();
    m.mask = 15;
    for (let s = 0; s < 4; s++) set(m, s, { pre, solo: Number(s === 1) });
    expect(capture(m, new Float64Array(MIX_WORDS))).toBe(true);
    expect(m.process(inputs, 128)).toBe(true);
    const packet = bufferPacket();
    m.copy(packet, 0, 128);
    for (const c of [0, 1]) {
      const sum = (i: number) => inputs.reduce((v, pair) => v + (pair[c]![i - 64] ?? 0), 0);
      for (const b of [0, 2]) expect(error(m.buses[b]!.planes[c + 4]!, 128, sum)).toBeLessThanOrEqual(leakage);
      expect(error(packet.block.subarray((10 + c) * CAPACITY), 128, sum)).toBeLessThanOrEqual(1e-5);
      expect(error(m.buses[1]!.planes[c + 4]!, 128, (i) => inputs[1]![c]![i - 64] ?? 0)).toBeLessThanOrEqual(leakage);
    }
  });

  it.each([0, 1])("静音侧链不触发，解除后音乐衰减 12 dB，pre=%i", (pre) => {
    const m = new Mixer(wasm, rate);
    const inputs = tones();
    m.mask = 3;
    set(m, 0, { pre, side: 1, mute: 1 });
    set(m, 1, { pre, duck: 1 });
    for (const muted of [true, false]) {
      if (!muted) set(m, 0, { pre, side: 1, send0: 0, send1: 0, send2: 0 });
      for (let block = 0; block < 6; block++) {
        expect(m.process(inputs, CAPACITY)).toBe(true);
        if (!muted && block < 5) continue;
        for (const bus of m.buses)
          for (const c of [0, 1]) {
            const out = bus.planes[4 + c]!;
            const ref = inputs[1]![c]!;
            if (muted)
              expect(
                error(out, CAPACITY, (i) => ref[(i + CAPACITY - 64) % CAPACITY]! * Number(block > 0 || i >= 64)),
              ).toBeLessThanOrEqual(leakage);
            else expect(Math.abs(20 * Math.log10(Math.abs(out[64]! / ref[0]!)) + 12)).toBeLessThanOrEqual(1);
          }
      }
    }
  });

  for (const [name, module] of [
    ["当前", wasm],
    ["旧版", legacy],
  ] as const)
    it(`${name} v2 快照中途关闭发送，保留原有平滑曲线及同帧改参`, () => {
      const live = new Mixer(module, rate);
      const replay = new Mixer(module, rate);
      const inputs = tones();
      live.mask = replay.mask = 1;
      set(live, 0, { pre: 1 });
      expect(live.process(inputs, 128)).toBe(true);
      set(live, 0, { pre: 1, send2: 0 });
      expect(live.process(inputs, 17)).toBe(true);
      const state = new Float64Array(MIX_WORDS);
      expect(capture(live, state)).toBe(true);
      replay.strips[0]!.prepared = prepare({ ...defaults(), pre: 1, send2: 0 }, rate);
      restore(replay, state);
      for (const m of [live, replay]) {
        set(m, 0, { pre: 1, send2: 0, solo: 1 });
        expect(m.process(inputs, 513)).toBe(true);
        for (const c of [0, 1]) {
          // 旧版发送从 1 衰减，快照前已走 17 帧，发送发生在总线保护前。
          const residual = error(
            m.buses[2]!.planes[c + 4]!,
            513,
            (i) => (inputs[0]![c]![i - 64] ?? 0) * Math.exp(-(17 + i - 32 + 1) / 480),
          );
          expect(residual).toBeLessThanOrEqual(1e-5);
        }
      }
    });
});
