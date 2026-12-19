import { describe, expect, it } from "vitest";
import { applyDynamics, type DynamicsSettings } from "../../src/core/process/dynamics";

const SAMPLE_RATE = 48000;

/** 生成正弦。 */
function sine(seconds: number, amplitude: number, frequency = 1000): Float32Array {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
  }
  return output;
}

/** 默认设置。 */
function settings(overrides: Partial<DynamicsSettings> = {}): DynamicsSettings {
  return {
    enabled: true,
    thresholdDb: -30,
    maxBoostDb: 4,
    ratio: 2,
    attackSamples: 480,
    releaseSamples: 9600,
    bandCount: 4,
    crossoverHz: [200, 2000, 8000],
    lookaheadSamples: 0,
    stereoLink: true,
    ...overrides,
  };
}

/** 计算后半段 RMS。 */
function rmsSecondHalf(signal: Float32Array): number {
  const start = Math.floor(signal.length / 2);
  let sum = 0;
  for (let i = start; i < signal.length; i += 1) {
    const value = signal[i] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum / (signal.length - start));
}

/** dB 比。 */
function gainDb(before: number, after: number): number {
  return 20 * Math.log10(after / before);
}

describe("四分频向上压缩", () => {
  it("低于阈值的信号被提升，且不超过 maxBoostDb", () => {
    const quiet = sine(1, 0.01);
    const before = rmsSecondHalf(quiet);
    const result = applyDynamics([quiet], SAMPLE_RATE, settings());
    const after = rmsSecondHalf(result.samples[0] ?? new Float32Array(0));
    const gain = gainDb(before, after);
    expect(gain).toBeGreaterThan(2.5);
    expect(gain).toBeLessThanOrEqual(4.5);
  });

  it("高于阈值的信号不提升", () => {
    const loud = sine(1, 0.5);
    const before = rmsSecondHalf(loud);
    const result = applyDynamics([loud], SAMPLE_RATE, settings());
    const after = rmsSecondHalf(result.samples[0] ?? new Float32Array(0));
    expect(Math.abs(gainDb(before, after))).toBeLessThan(0.3);
  });

  it("最大提升受 maxBoostDb 限制", () => {
    const quiet = sine(1, 0.005);
    const before = rmsSecondHalf(quiet);
    const result = applyDynamics([quiet], SAMPLE_RATE, settings({ maxBoostDb: 1.5, thresholdDb: -20, ratio: 4 }));
    const after = rmsSecondHalf(result.samples[0] ?? new Float32Array(0));
    const gain = gainDb(before, after);
    expect(gain).toBeLessThanOrEqual(2.2);
  });

  it("bandCount=1 单频段处理", () => {
    const quiet = sine(1, 0.01);
    const before = rmsSecondHalf(quiet);
    const result = applyDynamics([quiet], SAMPLE_RATE, settings({ bandCount: 1 }));
    const after = rmsSecondHalf(result.samples[0] ?? new Float32Array(0));
    expect(gainDb(before, after)).toBeGreaterThan(2.5);
  });

  it("stereoLink=true 时右声道跟随左声道包络", () => {
    const left = sine(1, 0.5);
    const right = sine(1, 0.01, 1000);
    const linked = applyDynamics([left, right], SAMPLE_RATE, settings({ stereoLink: true }));
    const linkedRight = rmsSecondHalf(linked.samples[1] ?? new Float32Array(0));
    const rightBefore = rmsSecondHalf(right);
    expect(Math.abs(gainDb(rightBefore, linkedRight))).toBeLessThan(0.3);
    const unlinked = applyDynamics([left, right], SAMPLE_RATE, settings({ stereoLink: false }));
    const unlinkedRight = rmsSecondHalf(unlinked.samples[1] ?? new Float32Array(0));
    expect(gainDb(rightBefore, unlinkedRight)).toBeGreaterThan(2.5);
  });

  it("合峰超过 1.0 时等比例衰减并写入 DYNAMICS_SUM_OVER", () => {
    const length = SAMPLE_RATE;
    const channels = [0.2, 0.2].map(() => {
      const signal = new Float32Array(length);
      for (let i = 0; i < length; i += 1) {
        signal[i] =
          0.2 * Math.sin((2 * Math.PI * 100 * i) / SAMPLE_RATE) +
          0.2 * Math.sin((2 * Math.PI * 1000 * i) / SAMPLE_RATE) +
          0.2 * Math.sin((2 * Math.PI * 4000 * i) / SAMPLE_RATE) +
          0.2 * Math.sin((2 * Math.PI * 12000 * i) / SAMPLE_RATE);
      }
      return signal;
    });
    const result = applyDynamics(channels, SAMPLE_RATE, settings({ thresholdDb: -6, maxBoostDb: 6, ratio: 4 }));
    expect(result.warnings).toContain("DYNAMICS_SUM_OVER");
    for (const channel of result.samples) {
      for (const value of channel) {
        expect(Math.abs(value)).toBeLessThanOrEqual(1.0000001);
      }
    }
  });

  it("输出长度一致、有限值，输入不被修改，中止抛出", () => {
    const input = sine(0.2, 0.1);
    const copy = input.slice();
    const result = applyDynamics([input], SAMPLE_RATE, settings());
    expect(result.samples[0]?.length).toBe(input.length);
    for (const value of result.samples[0] ?? []) {
      expect(Number.isFinite(value)).toBe(true);
    }
    for (let i = 0; i < input.length; i += 1) {
      expect(input[i]).toBe(copy[i]);
    }
    const controller = new AbortController();
    controller.abort();
    expect(() => applyDynamics([input], SAMPLE_RATE, settings(), controller.signal)).toThrow();
  });
});
