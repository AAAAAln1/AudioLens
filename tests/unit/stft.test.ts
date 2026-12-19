import { describe, expect, it } from "vitest";
import { framePower, istft, stft } from "../../src/core/dsp/stft";

/** 确定性伪随机。 */
function noise(n: number, seed = 424242): Float32Array {
  const output = new Float32Array(n);
  let state = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    output[i] = (state / 4294967296 - 0.5) * 0.5;
  }
  return output;
}

describe("STFT", () => {
  it("白噪声重构误差低于 -120 dBFS", () => {
    const input = noise(65536);
    const frames = stft(input, 4096);
    const restored = istft(frames);
    let errorEnergy = 0;
    let signalEnergy = 0;
    for (let i = 0; i < input.length; i += 1) {
      const difference = (restored[i] ?? 0) - (input[i] ?? 0);
      errorEnergy += difference * difference;
      signalEnergy += (input[i] ?? 0) * (input[i] ?? 0);
    }
    const errorRms = Math.sqrt(errorEnergy / input.length);
    const signalRms = Math.sqrt(signalEnergy / input.length);
    const relativeDb = 20 * Math.log10(Math.max(errorRms, 1e-12) / Math.max(signalRms, 1e-12));
    expect(relativeDb).toBeLessThan(-120);
  });

  it("支持 2048/4096/8192 且 hop 为 fftSize/4", () => {
    const input = noise(20000, 99);
    for (const fftSize of [2048, 4096, 8192]) {
      const frames = stft(input, fftSize);
      expect(frames.fftSize).toBe(fftSize);
      expect(frames.hopSize).toBe(fftSize / 4);
      expect(frames.frames.length).toBeGreaterThan(0);
      const frame = frames.frames[0];
      expect(frame?.real.length).toBe(fftSize);
      expect(frame?.imag.length).toBe(fftSize);
      expect(frame?.frameIndex).toBe(0);
      const restored = istft(frames);
      expect(restored.length).toBe(input.length);
      let maxError = 0;
      for (let i = 0; i < input.length; i += 1) {
        maxError = Math.max(maxError, Math.abs((restored[i] ?? 0) - (input[i] ?? 0)));
      }
      expect(maxError).toBeLessThan(1e-5);
    }
  });

  it("非法 fftSize 抛出异常；空输入可往返", () => {
    expect(() => stft(new Float32Array(1024), 1024)).toThrow();
    const empty = stft(new Float32Array(0), 4096);
    expect(empty.frames.length).toBeGreaterThan(0);
    expect(istft(empty).length).toBe(0);
  });

  it("framePower 与频谱幅度一致", () => {
    const input = noise(4096, 7);
    const frames = stft(input, 2048);
    const first = frames.frames[0];
    expect(first).toBeDefined();
    if (!first) {
      return;
    }
    const power = framePower(first);
    for (let k = 0; k < power.length; k += 1) {
      const re = first.real[k] ?? 0;
      const im = first.imag[k] ?? 0;
      expect(power[k]).toBeCloseTo(re * re + im * im, 8);
    }
  });
});
