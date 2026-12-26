import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import {
  BAND_COUNT,
  BAND_EDGES_HZ,
  averagePowerSpectrum,
  bandDeviationDb,
  bandEnergyDb,
  findHfCutoff,
  findResonances,
  rangeMeanDb,
  referenceRangeMeanDb,
  toMono,
} from "../../src/core/dsp/bands";
import { fftReal, sqrtHann } from "../../src/core/dsp/fft";

const SAMPLE_RATE = 48000;

describe("平均功率谱", () => {
  it.each([[2, 7], [64, 0], [64, 1], [64, 16], [64, 64], [64, 159], [4096, 8193]])(
    "FFT %i、长度 %i 与逐帧独立补零的结果逐位一致",
    (size, length) => {
      const input = Float32Array.from({ length }, (_, i) => Math.cos(i * 0.17) - 0.2);
      const original = input.slice();
      const window = sqrtHann(size);
      const hop = size / 4;
      const expected = new Float64Array(size / 2 + 1);
      let count = 0;
      // 参考实现为每帧分配独立缓冲，包含末尾全零帧。
      for (let start = hop - size; start < length + size; start += hop) {
        const frame = window.map((weight, i) => (input[start + i] ?? 0) * weight);
        const { real, imag } = fftReal(frame);
        for (let k = 0; k < expected.length; k += 1) {
          expected[k] = expected[k]! + real[k]! * real[k]! + imag[k]! * imag[k]!;
        }
        count += 1;
      }
      const scale = 1 / (count * window.reduce((sum, value) => sum + value * value, 0));
      const actual = averagePowerSpectrum([input], size);
      expect(new Uint8Array(actual.buffer)).toEqual(new Uint8Array(expected.map((p) => p * scale).buffer));
      expect(input).toEqual(original);
    },
  );
});

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

/** 确定性白噪声（xorshift128，避免线性同余的低频相关性）。 */
function whiteNoise(seconds: number, seed = 20260101): Float32Array {
  const length = Math.floor(SAMPLE_RATE * seconds);
  const output = new Float32Array(length);
  let x = seed >>> 0 || 1;
  let y = 362436069;
  let z = 521288629;
  let w = 88675123;
  for (let i = 0; i < length; i += 1) {
    const t = (x ^ (x << 11)) >>> 0;
    x = y;
    y = z;
    z = w;
    w = (w ^ (w >>> 19) ^ (t ^ (t >>> 8))) >>> 0;
    output[i] = (w / 4294967296 - 0.5) * 0.2;
  }
  return output;
}

describe("17 段频段", () => {
  it("边界与频段数量正确", () => {
    expect(BAND_COUNT).toBe(17);
    expect(BAND_EDGES_HZ).toHaveLength(18);
    expect(BAND_EDGES_HZ[0]).toBe(20);
    expect(BAND_EDGES_HZ[17]).toBe(20000);
  });

  it("白噪声每 Hz 能量误差 ≤ 0.5 dB", () => {
    const noise = whiteNoise(20);
    const energyDb = bandEnergyDb([noise], SAMPLE_RATE);
    const perHz: number[] = [];
    for (let b = 0; b < BAND_COUNT; b += 1) {
      const width = (BAND_EDGES_HZ[b + 1] ?? 0) - (BAND_EDGES_HZ[b] ?? 0);
      perHz.push((energyDb[b] ?? -120) - 10 * Math.log10(width));
    }
    const max = Math.max(...perHz);
    const min = Math.min(...perHz);
    expect(max - min).toBeLessThanOrEqual(0.5);
  });

  it("静音输出 -120 dB", () => {
    const silence = new Float32Array(SAMPLE_RATE);
    const energyDb = bandEnergyDb([silence], SAMPLE_RATE);
    for (let b = 0; b < BAND_COUNT; b += 1) {
      expect(energyDb[b]).toBe(-120);
    }
  });

  it("双声道单声道基准为平均而非单侧", () => {
    const left = whiteNoise(1, 5);
    const right = new Float32Array(left.length);
    for (let i = 0; i < left.length; i += 1) {
      right[i] = -(left[i] ?? 0);
    }
    const mono = toMono([left, right]);
    for (let i = 0; i < mono.length; i += 1) {
      expect(Math.abs(mono[i] ?? 0)).toBeLessThan(1e-6);
    }
    const energyDb = bandEnergyDb([left, right], SAMPLE_RATE);
    for (let b = 0; b < BAND_COUNT; b += 1) {
      expect(energyDb[b]).toBe(-120);
    }
  });

  it("bandDeviationDb 按参考均值对齐，静音返回零", () => {
    const reference = Float64Array.from([-10, 4.5, 4.5, 2.5, 2, 1.5, 1, 0, 0, 0, 0, 0, -1, -2, -3, -6, -10]);
    const noise = whiteNoise(2);
    const deviation = bandDeviationDb([noise], SAMPLE_RATE, reference);
    let deviationMean = 0;
    let referenceMean = 0;
    for (let b = 0; b < BAND_COUNT; b += 1) {
      deviationMean += deviation[b] ?? 0;
      referenceMean += reference[b] ?? 0;
    }
    deviationMean /= BAND_COUNT;
    referenceMean /= BAND_COUNT;
    expect(Math.abs(deviationMean - referenceMean)).toBeLessThan(1e-6);
    const silenceDeviation = bandDeviationDb([new Float32Array(4800)], SAMPLE_RATE, reference);
    for (let b = 0; b < BAND_COUNT; b += 1) {
      expect(silenceDeviation[b]).toBe(0);
    }
  });

  it("区间平均能量：白噪声 Mud 指标接近 0", () => {
    const noise = whiteNoise(4, 9);
    const energyDb = bandEnergyDb([noise], SAMPLE_RATE);
    const mud = rangeMeanDb(energyDb, 150, 400) - rangeMeanDb(energyDb, 1000, 4000);
    expect(Math.abs(mud)).toBeLessThan(0.2);
    const reference = Float64Array.from([-10, 4.5, 4.5, 2.5, 2, 1.5, 1, 0, 0, 0, 0, 0, -1, -2, -3, -6, -10]);
    const referenceMean = referenceRangeMeanDb(reference, 1000, 4000);
    expect(Number.isFinite(referenceMean)).toBe(true);
    expect(referenceMean).toBeLessThan(0);
  });

  it("hf-cut 夹具的高频上限低于 16000Hz", () => {
    const fixture = loadFixture("hf-cut.wav");
    const cutoff = findHfCutoff(fixture.samples, fixture.sampleRate);
    expect(cutoff).toBeGreaterThan(9000);
    expect(cutoff).toBeLessThan(16000);
  });

  it("白噪声高频上限接近 20000Hz", () => {
    const noise = whiteNoise(2);
    const cutoff = findHfCutoff([noise], SAMPLE_RATE);
    expect(cutoff).toBeGreaterThan(19000);
  });

  it("mud-bump 夹具在 40–300Hz 检测到共振", () => {
    const fixture = loadFixture("mud-bump.wav");
    const resonances = findResonances(fixture.samples, fixture.sampleRate);
    expect(resonances.length).toBeGreaterThan(0);
    for (const resonance of resonances) {
      expect(resonance.frequencyHz).toBeGreaterThanOrEqual(40);
      expect(resonance.frequencyHz).toBeLessThanOrEqual(300);
      expect(resonance.gainDb).toBeGreaterThan(3.5);
      expect(resonance.q).toBeGreaterThan(3.5);
    }
  });
});
