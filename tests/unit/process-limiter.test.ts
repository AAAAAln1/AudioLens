import { describe, expect, it } from "vitest";
import { truePeakDbtp } from "../../src/core/dsp/truepeak";
import {
  convergeTruePeak,
  softClipChannels,
  softClipSample,
  type PeakConvergenceSettings,
  type SoftClipSettings,
} from "../../src/core/process/limiter";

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

/** 软削波设置。 */
function softClipSettings(overrides: Partial<SoftClipSettings> = {}): SoftClipSettings {
  return { knee: 0.45, ceiling: 0.95, type: "tanh", mix: 1, ...overrides };
}

/** 收敛设置。 */
function convergenceSettings(overrides: Partial<PeakConvergenceSettings> = {}): PeakConvergenceSettings {
  return {
    targetTruePeakDbtp: -1,
    limiterMarginDb: 0.8,
    maxIterations: 4,
    softClip: softClipSettings(),
    ...overrides,
  };
}

describe("软削波", () => {
  it("三种曲线单调、连续、无 NaN 且不超过 ceiling", () => {
    for (const type of ["tanh", "atan", "cubic"] as const) {
      const settings = softClipSettings({ type });
      let previous = softClipSample(-1.5, settings);
      for (let x = -1.5; x <= 1.5; x += 0.001) {
        const value = softClipSample(x, settings);
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(previous - 1e-9);
        expect(Math.abs(value)).toBeLessThanOrEqual(settings.ceiling + 1e-9);
        previous = value;
      }
      const below = softClipSample(settings.knee - 1e-6, settings);
      const above = softClipSample(settings.knee + 1e-6, settings);
      expect(Math.abs(above - below)).toBeLessThan(1e-3);
    }
  });

  it("mix=0 完全干声，mix=1 完全湿声", () => {
    const dry = softClipSettings({ mix: 0 });
    expect(softClipSample(0.8, dry)).toBe(0.8);
    const wet = softClipSettings({ mix: 1 });
    expect(softClipSample(0.8, wet)).toBeLessThan(0.8);
    const half = softClipSettings({ mix: 0.5 });
    expect(softClipSample(0.8, half)).toBeCloseTo((0.8 + softClipSample(0.8, wet)) / 2, 10);
  });

  it("软削波处理多声道：长度一致、输入不变、中止抛出", () => {
    const input = sine(0.2, 0.9);
    const copy = input.slice();
    const output = softClipChannels([input, input], softClipSettings());
    expect(output).toHaveLength(2);
    expect(output[0]?.length).toBe(input.length);
    for (let i = 0; i < input.length; i += 1) {
      expect(input[i]).toBe(copy[i]);
    }
    const controller = new AbortController();
    controller.abort();
    expect(() => softClipChannels([input], softClipSettings(), controller.signal)).toThrow();
  });
});

describe("峰值收敛", () => {
  it("高电平正弦收敛到目标真峰值", () => {
    const input = sine(0.5, 0.95);
    const result = convergeTruePeak([input], SAMPLE_RATE, convergenceSettings());
    const peak = truePeakDbtp(result.samples, SAMPLE_RATE);
    expect(peak).toBeLessThanOrEqual(-0.9);
    expect(result.rounds.length).toBeGreaterThan(0);
    expect(result.rounds.length).toBeLessThanOrEqual(4);
    expect(result.warnings).not.toContain("PEAK_TARGET_NOT_REACHED");
  });

  it("低于目标的信号不改变", () => {
    const input = sine(0.2, 0.3);
    const result = convergeTruePeak([input], SAMPLE_RATE, convergenceSettings());
    expect(result.rounds).toHaveLength(0);
    for (let i = 0; i < input.length; i += 1) {
      expect(result.samples[0]?.[i]).toBe(input[i]);
    }
  });

  it("双声道取较响声道收敛，输入不被修改", () => {
    const loud = sine(0.3, 0.95);
    const quiet = sine(0.3, 0.2, 500);
    const copy = loud.slice();
    const result = convergeTruePeak([quiet, loud], SAMPLE_RATE, convergenceSettings());
    expect(truePeakDbtp(result.samples, SAMPLE_RATE)).toBeLessThanOrEqual(-0.9);
    for (let i = 0; i < loud.length; i += 1) {
      expect(loud[i]).toBe(copy[i]);
    }
  });

  it("中止抛出 PROCESS_ABORTED", () => {
    const controller = new AbortController();
    controller.abort();
    expect(() => convergeTruePeak([sine(0.1, 0.9)], SAMPLE_RATE, convergenceSettings(), controller.signal)).toThrow();
  });
});
