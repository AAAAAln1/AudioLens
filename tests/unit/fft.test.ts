import { describe, expect, it } from "vitest";
import { fftReal, hann, ifftComplex, magnitudeSpectrum, nextPowerOfTwo, sqrtHann } from "../../src/core/dsp/fft";

/** 确定性伪随机。 */
function noise(n: number, seed = 12345): Float64Array {
  const output = new Float64Array(n);
  let state = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    output[i] = state / 4294967296 - 0.5;
  }
  return output;
}

describe("FFT", () => {
  it("nextPowerOfTwo 返回最小 2 的幂", () => {
    expect(nextPowerOfTwo(1)).toBe(1);
    expect(nextPowerOfTwo(2)).toBe(2);
    expect(nextPowerOfTwo(1000)).toBe(1024);
    expect(nextPowerOfTwo(4096)).toBe(4096);
    expect(nextPowerOfTwo(4097)).toBe(8192);
  });

  it("非法长度抛出 AudioLensError", () => {
    expect(() => nextPowerOfTwo(0)).toThrow();
    expect(() => nextPowerOfTwo(Number.NaN)).toThrow();
    expect(() => fftReal(new Float64Array(1000))).toThrow();
    expect(() => ifftComplex({ real: new Float64Array(4), imag: new Float64Array(2) })).toThrow();
  });

  it("脉冲响应所有频点幅度为 1", () => {
    const n = 1024;
    const impulse = new Float64Array(n);
    impulse[0] = 1;
    const magnitude = magnitudeSpectrum(fftReal(impulse));
    for (let k = 0; k < n; k += 1) {
      expect(Math.abs((magnitude[k] ?? 0) - 1)).toBeLessThanOrEqual(1e-6);
    }
  });

  it("正弦峰值 bin 与理论 bin 一致", () => {
    const n = 4096;
    const sampleRate = 48000;
    const expectedBin = 85;
    const frequency = (expectedBin * sampleRate) / n;
    const input = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      input[i] = Math.sin((2 * Math.PI * frequency * i) / sampleRate);
    }
    const magnitude = magnitudeSpectrum(fftReal(input));
    let peakBin = 0;
    for (let k = 1; k < n / 2; k += 1) {
      if ((magnitude[k] ?? 0) > (magnitude[peakBin] ?? 0)) {
        peakBin = k;
      }
    }
    expect(peakBin).toBe(expectedBin);
  });

  it("Parseval 能量守恒（相对误差 ≤ 1e-6）", () => {
    const n = 2048;
    const input = noise(n);
    let timeEnergy = 0;
    for (let i = 0; i < n; i += 1) {
      const value = input[i] ?? 0;
      timeEnergy += value * value;
    }
    const spectrum = fftReal(input);
    let frequencyEnergy = 0;
    for (let k = 0; k < n; k += 1) {
      const re = spectrum.real[k] ?? 0;
      const im = spectrum.imag[k] ?? 0;
      frequencyEnergy += re * re + im * im;
    }
    frequencyEnergy /= n;
    const relativeError = Math.abs(timeEnergy - frequencyEnergy) / timeEnergy;
    expect(relativeError).toBeLessThanOrEqual(1e-6);
  });

  it("IFFT 往返误差极小", () => {
    const n = 1024;
    const input = noise(n, 777);
    const restored = ifftComplex(fftReal(input));
    for (let i = 0; i < n; i += 1) {
      expect(Math.abs((restored[i] ?? 0) - (input[i] ?? 0))).toBeLessThanOrEqual(1e-10);
    }
  });

  it("Hann 与 sqrt-Hann 窗满足端点、对称与 COLA", () => {
    const n = 64;
    const window = hann(n);
    const root = sqrtHann(n);
    expect(window[0]).toBeCloseTo(0, 12);
    expect(root[0]).toBeCloseTo(0, 12);
    for (let i = 0; i < n; i += 1) {
      expect(window[i]).toBeCloseTo(window[(n - i) % n] ?? 0, 12);
      expect(root[i]).toBeCloseTo(Math.sqrt(window[i] ?? 0), 12);
    }
    const hop = n / 4;
    for (let i = 0; i < n; i += 1) {
      let sum = 0;
      for (let shift = 0; shift < 4; shift += 1) {
        sum += window[(i + shift * hop) % n] ?? 0;
      }
      expect(sum).toBeCloseTo(2, 6);
    }
  });
});
