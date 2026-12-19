import { describe, expect, it } from "vitest";
import {
  assertStable,
  cascade,
  highPass,
  highShelf,
  lowPass,
  lowShelf,
  peaking,
  processBiquad,
  type BiquadCoefficients,
} from "../../src/core/dsp/biquad";

const SAMPLE_RATE = 48000;

/**
 * 计算频响幅度（dB）。
 *
 * @param coefficients 系数
 * @param frequency Hz
 * @returns dB
 */
function gainDb(coefficients: BiquadCoefficients, frequency: number): number {
  const omega = (2 * Math.PI * frequency) / SAMPLE_RATE;
  const cos1 = Math.cos(omega);
  const sin1 = Math.sin(omega);
  const cos2 = Math.cos(2 * omega);
  const sin2 = Math.sin(2 * omega);
  const numRe = coefficients.b0 + coefficients.b1 * cos1 + coefficients.b2 * cos2;
  const numIm = -(coefficients.b1 * sin1 + coefficients.b2 * sin2);
  const denRe = 1 + coefficients.a1 * cos1 + coefficients.a2 * cos2;
  const denIm = -(coefficients.a1 * sin1 + coefficients.a2 * sin2);
  const num = Math.hypot(numRe, numIm);
  const den = Math.hypot(denRe, denIm);
  return 20 * Math.log10(num / den);
}

describe("Biquad", () => {
  it("peaking 在中心频率提升指定增益", () => {
    const coefficients = peaking(SAMPLE_RATE, 1000, 1, 6);
    expect(gainDb(coefficients, 1000)).toBeCloseTo(6, 1);
    expect(Math.abs(gainDb(coefficients, 50))).toBeLessThan(0.5);
    expect(Math.abs(gainDb(coefficients, 15000))).toBeLessThan(0.5);
  });

  it("lowShelf 与 highShelf 在目标区域生效", () => {
    const low = lowShelf(SAMPLE_RATE, 200, 0.707, 6);
    expect(gainDb(low, 30)).toBeCloseTo(6, 1);
    expect(Math.abs(gainDb(low, 10000))).toBeLessThan(0.5);
    const high = highShelf(SAMPLE_RATE, 4000, 0.707, 6);
    expect(gainDb(high, 15000)).toBeCloseTo(6, 1);
    expect(Math.abs(gainDb(high, 100))).toBeLessThan(0.5);
  });

  it("highPass 与 lowPass 频率选择性正确", () => {
    const high = highPass(SAMPLE_RATE, 1000, 0.707);
    expect(gainDb(high, 100)).toBeLessThan(-30);
    expect(Math.abs(gainDb(high, 8000))).toBeLessThan(0.5);
    const low = lowPass(SAMPLE_RATE, 1000, 0.707);
    expect(gainDb(low, 8000)).toBeLessThan(-30);
    expect(Math.abs(gainDb(low, 100))).toBeLessThan(0.5);
  });

  it("100 组随机滤波器系数全部稳定且输出有限", () => {
    let state = 987654321;
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const input = new Float32Array(2048);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * 0.5;
    }
    for (let trial = 0; trial < 100; trial += 1) {
      const frequency = 20 + next() * (SAMPLE_RATE / 2 - 40);
      const q = 0.3 + next() * 9.7;
      const gain = -12 + next() * 24;
      const kind = trial % 5;
      const coefficients =
        kind === 0
          ? peaking(SAMPLE_RATE, frequency, q, gain)
          : kind === 1
            ? lowShelf(SAMPLE_RATE, frequency, q, gain)
            : kind === 2
              ? highShelf(SAMPLE_RATE, frequency, q, gain)
              : kind === 3
                ? highPass(SAMPLE_RATE, frequency, q)
                : lowPass(SAMPLE_RATE, frequency, q);
      assertStable(coefficients);
      const output = processBiquad(input, coefficients);
      for (let i = 0; i < output.length; i += 1) {
        expect(Number.isFinite(output[i] ?? Number.NaN)).toBe(true);
      }
    }
  });

  it("不稳定系数抛出 DSP_UNSTABLE_FILTER", () => {
    expect(() => assertStable({ b0: 1, b1: 0, b2: 0, a1: 2, a2: 0 })).toThrow(/DSP_UNSTABLE_FILTER|不稳定/);
    expect(() => assertStable({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 1.1 })).toThrow();
    expect(() => processBiquad(new Float32Array(8), { b0: 1, b1: 0, b2: 0, a1: 0, a2: -1 })).toThrow();
  });

  it("级联等价于逐级处理，且输入不被修改", () => {
    const input = new Float32Array(512);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * 200 * i) / SAMPLE_RATE);
    }
    const original = input.slice();
    const first = highPass(SAMPLE_RATE, 80, 0.707);
    const second = peaking(SAMPLE_RATE, 1000, 1, 3);
    const cascaded = cascade(input, [first, second]);
    const sequential = processBiquad(processBiquad(input, first), second);
    for (let i = 0; i < input.length; i += 1) {
      expect(cascaded[i]).toBeCloseTo(sequential[i] ?? 0, 5);
      expect(input[i]).toBe(original[i]);
    }
  });
});
