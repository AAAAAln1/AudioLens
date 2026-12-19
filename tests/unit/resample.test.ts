import { describe, expect, it } from "vitest";
import { resample } from "../../src/core/audio/resample";

const SAMPLE_RATE = 48000;

/** 生成正弦。 */
function sine(seconds: number, amplitude: number, frequency = 1000, sampleRate = SAMPLE_RATE): Float32Array {
  const length = Math.floor(seconds * sampleRate);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return output;
}

/** Pearson 相关系数。 */
function correlation(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const length = Math.min(a.length, b.length);
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < length; i += 1) {
    meanA += a[i] ?? 0;
    meanB += b[i] ?? 0;
  }
  meanA /= length;
  meanB /= length;
  let covariance = 0;
  let varianceA = 0;
  let varianceB = 0;
  for (let i = 0; i < length; i += 1) {
    const da = (a[i] ?? 0) - meanA;
    const db = (b[i] ?? 0) - meanB;
    covariance += da * db;
    varianceA += da * da;
    varianceB += db * db;
  }
  return covariance / Math.sqrt(varianceA * varianceB);
}

/** RMS。 */
function rms(signal: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < signal.length; i += 1) {
    const value = signal[i] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum / signal.length);
}

describe("重采样", () => {
  it("48k→24k→48k 正弦相关系数 ≥ 0.999，幅度误差 ≤ 0.1 dB", () => {
    const signal = sine(1, 0.5);
    const down = resample(signal, 48000, 24000);
    const up = resample(down, 24000, 48000);
    expect(up.length).toBe(signal.length);
    const corr = correlation(signal, up);
    expect(corr).toBeGreaterThanOrEqual(0.999);
    const amplitudeErrorDb = Math.abs(20 * Math.log10(rms(up) / rms(signal)));
    expect(amplitudeErrorDb).toBeLessThanOrEqual(0.1);
  });

  it("输出长度等于 round(inputLength * target / source)", () => {
    const signal = sine(0.5, 0.3);
    const output = resample(signal, 48000, 44100);
    expect(output.length).toBe(Math.round((signal.length * 44100) / 48000));
    const up = resample(signal, 48000, 96000);
    expect(up.length).toBe(signal.length * 2);
  });

  it("同采样率返回等值副本且不共享内存", () => {
    const signal = sine(0.1, 0.4);
    const output = resample(signal, 48000, 48000);
    expect(output).not.toBe(signal);
    expect(output.length).toBe(signal.length);
    for (let i = 0; i < signal.length; i += 1) {
      expect(output[i]).toBe(signal[i]);
    }
  });

  it("44.1k→48k 幅度误差 ≤ 0.1 dB", () => {
    const signal = sine(1, 0.5, 1000, 44100);
    const output = resample(signal, 44100, 48000);
    const amplitudeErrorDb = Math.abs(20 * Math.log10(rms(output) / rms(signal)));
    expect(amplitudeErrorDb).toBeLessThanOrEqual(0.1);
  });

  it("非法采样率抛出异常，输入不被修改", () => {
    expect(() => resample(new Float32Array(10), 0, 48000)).toThrow();
    expect(() => resample(new Float32Array(10), 48000, 0)).toThrow();
    const signal = sine(0.05, 0.3);
    const copy = signal.slice();
    resample(signal, 48000, 32000);
    for (let i = 0; i < signal.length; i += 1) {
      expect(signal[i]).toBe(copy[i]);
    }
  });
});
