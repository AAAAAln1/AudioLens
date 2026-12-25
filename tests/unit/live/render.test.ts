import fs from "node:fs";
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import lock from "../../../config/live-dsp.json";
import { prepare, LiveKernel } from "../../../src/core/live/kernel";
import { integratedLufs } from "../../../src/core/dsp/loudness";
import { Mixer, bufferPacket } from "../../../src/core/live/mix";
import { capture, MIX_WORDS } from "../../../src/core/live/snapshot";
import { defaults, convert, preset, listening, checked, graphic, response } from "../../../src/core/live/parameters";
const bytes = fs.readFileSync("src/workers/live/audiolens_live.wasm");
const wasm = new WebAssembly.Module(bytes);
describe("共享内核与数字总线", () => {
  it.each([0, 1])("录制边界不改变节目与监听样本，推前发送 %i", (pre) => {
    const reference = new Mixer(wasm, 48000),
      live = new Mixer(wasm, 48000);
    const samples = [[Float32Array.from({ length: 513 }, (_, i) => 1.1 * Math.cos(i * 0.24))]];
    for (const m of [live, reference]) {
      m.mask = 1;
      m.set(0, prepare({ ...defaults(), pre }, 48000));
      m.process(samples, 513);
    }
    for (let step = 0; step < 2; step++) {
      expect(capture(live, new Float64Array(MIX_WORDS))).toBe(true);
      for (const n of [1, 17, 46, 513]) {
        for (const m of [live, reference]) expect(m.process(samples, n)).toBe(true);
        for (const bus of [0, 1])
          for (const ch of [4, 5])
            expect(live.buses[bus]!.planes[ch]!.slice(0, n)).toEqual(reference.buses[bus]!.planes[ch]!.slice(0, n));
        if (n < 513) expect(live.buses[2]!.planes[4]!.slice(0, n)).toEqual(new Float32Array(n));
      }
      live.endRecording();
    }
  });
  it("核验锁文件，无外部导入", () => {
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(lock.sha256);
    expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  });
  for (const rate of [44100, 48000, 96000])
    it(`P0 ${rate} Hz 变长块左右逐样本一致`, () => {
      const k = new LiveKernel(wasm, rate);
      expect(k.update(prepare(defaults(), rate))).toBe(true);
      let start = 0;
      for (const n of [1, 127, 240, 17, 480, 513, 64, 128, 256, 512, 1024]) {
        for (let i = 0; i < n; i++) {
          k.planes[0]![i] = (start + i + 1) / 8192;
          k.planes[1]![i] = -(start + i + 1) / 8192;
        }
        expect(k.run(n)).toBe(1);
        for (let i = 0; i < n; i++)
          for (let c = 0; c < 2; c++) {
            const expected = Math.max(0, start + i + 1 - k.api.latency()) / 8192;
            expect(Math.abs(k.planes[c + 4]![i]! - (c ? -expected : expected))).toBe(0);
          }
        start += n;
      }
      k.planes[0]![0] = Infinity;
      k.planes[1]![1] = NaN;
      k.run(64);
      expect(k.api.fault_count(k.handle)).toBe(2n);
    });
  it("四路标识分别发送，监听独听不影响节目，紧急静音覆盖三总线", () => {
    const m = new Mixer(wasm, 48000);
    m.mask = 15;
    const inputs = [317, 613, 997, 1511].map((f) => [
      Float32Array.from({ length: 1024 }, (_, i) => 0.04 * Math.sin((i * 2 * Math.PI * f) / 48000)),
    ]);
    for (let s = 0; s < 4; s++)
      m.set(s, prepare({ ...defaults(), solo: Number(s === 1), send2: s === 2 ? 0 : 100 }, 48000));
    for (let b = 0; b < 10; b++) expect(m.process(inputs, 1024)).toBe(true);
    for (let i = 64; i < 1024; i++) {
      const sum = inputs.reduce((a, row) => a + row[0]![i - 64]!, 0);
      expect(m.buses[0]!.planes[4]![i]).toBeCloseTo(sum, 6);
      expect(m.buses[1]!.planes[4]![i]).toBeCloseTo(inputs[1]![0]![i - 64]!, 6);
      expect(m.buses[2]!.planes[4]![i]).toBeCloseTo(sum - inputs[2]![0]![i - 64]!, 6);
    }
    m.emergency(true);
    m.set(1, prepare({ ...defaults(), level: 12 }, 48000));
    m.process(inputs, 1024);
    for (const b of m.buses) expect(b.planes[4]!.every((v) => v === 0)).toBe(true);
    const packet = bufferPacket();
    m.copy(packet, 0, 1024);
    expect(packet.block.slice(0, 1024)).toEqual(inputs[0]![0]);
  });
  it("实际 1 kHz 增益符合图示 EQ，切换预览不改原参数", () => {
    const p = { ...defaults(), "g10.5": 6 },
      k = new LiveKernel(wasm, 48000);
    expect(k.update(prepare(p, 48000))).toBe(true);
    const x = k.planes[0]!;
    for (let i = 0; i < 1920; i++) x[i] = 0.1 * Math.sin((i * Math.PI) / 24);
    k.run(1920);
    const amp = Math.max(...k.planes[2]!.slice(960, 1920));
    expect(Math.abs(20 * Math.log10(amp / 0.1) - 6)).toBeLessThan(0.3);
    const preview = convert(p, 48000);
    expect(preview.rms).toBeLessThan(1);
    expect(p["g10.5"]).toBe(6);
    expect(response(graphic(p, 48000), 1000, 48000)).toBeCloseTo(6, 5);
    expect(convert(defaults(), 44100).max).toBe(0);
  });
  it.each([0.04, 0.1])("预设通过生产内核后保持宽带响度，只有长听轻降，输入系数 %s", (scale) => {
    const rate = 48000;
    // 固定种子的倍频程噪声，同时覆盖低频、语音和高频，用同一段 PCM 复测各档。
    let seed = 42;
    const octaves = new Float64Array(10);
    const pcm = Float32Array.from({ length: rate }, (_, i) => {
      const octave = Math.min(9, 31 - Math.clz32((i + 1) & -(i + 1)));
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      octaves[octave] = seed / 2147483648 - 1;
      return octaves.reduce((sum, v) => sum + v, 0) * scale;
    });
    function render(id: string, strength: number) {
      const mix = new Mixer(wasm, rate);
      mix.mask = 1;
      const patch = preset(id, strength);
      if (id !== "rest") expect(patch["input.gainDb"]).toBe(0);
      expect(mix.set(0, prepare({ ...defaults(), ...patch }, rate))).toBe(true);
      const channels = [new Float32Array(rate), new Float32Array(rate)];
      for (let start = 0; start < rate; start += 480) {
        const signal = pcm.subarray(start, start + 480);
        if (!mix.process([[signal, signal]], signal.length)) throw Error("音频处理失败");
        channels.forEach((out, c) => out.set(mix.buses[0]!.planes[c + 4]!.subarray(0, signal.length), start));
      }
      return integratedLufs(channels, rate);
    }
    const reference = render("flat", 1);
    for (const id of Object.keys(listening).filter((name) => name !== "flat")) {
      for (const strength of [0.5, 1, 1.5]) {
        const delta = render(id, strength) - reference;
        expect(delta, `${id}/${strength}`).toBeGreaterThanOrEqual(id === "rest" ? -3 : -0.1);
        expect(delta, `${id}/${strength}`).toBeLessThan(id === "rest" ? 0 : 3);
      }
    }
  });
  it("预设强度产生不同合法参数，保留用户静音与路由", () => {
    for (const id of Object.keys(listening)) {
      const variants = [0.5, 1, 1.5].map((s) => checked(preset(id, s), 48000));
      expect(new Set(variants.map((p) => JSON.stringify(p))).size).toBe(id === "flat" ? 1 : 3);
      expect(variants[0]).not.toHaveProperty("mute");
    }
  });
});
