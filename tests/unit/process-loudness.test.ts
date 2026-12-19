import { describe, expect, it } from "vitest";
import { integratedLufs, loudnessRange, truePeakDbtp } from "../../src/core/dsp/loudness";
import { normalizeLoudness, type LoudnessSettings } from "../../src/core/process/loudness";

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
function settings(overrides: Partial<LoudnessSettings> = {}): LoudnessSettings {
  return {
    targetLufs: -16,
    targetTruePeakDbtp: -1,
    lraProtection: true,
    peak: {
      targetTruePeakDbtp: -1,
      limiterMarginDb: 0.8,
      maxIterations: 4,
      softClip: { knee: 0.45, ceiling: 0.95, type: "tanh", mix: 1 },
    },
    ...overrides,
  };
}

describe("响度归一", () => {
  it("把低响度正弦归一至目标 LUFS（误差 ≤ 0.3）且真峰值达标", () => {
    const input = sine(2, 0.05);
    const result = normalizeLoudness([input], SAMPLE_RATE, settings());
    const lufs = integratedLufs(result.samples, SAMPLE_RATE);
    const peak = truePeakDbtp(result.samples, SAMPLE_RATE);
    expect(Math.abs(lufs - -16)).toBeLessThanOrEqual(0.3);
    expect(peak).toBeLessThanOrEqual(-0.9);
    expect(result.rounds.length).toBeGreaterThan(0);
  });

  it("LRA 保护降低有效目标", () => {
    const quiet = sine(2, 0.03);
    const loud = sine(2, 0.5);
    const combined = new Float32Array(quiet.length + loud.length);
    combined.set(quiet, 0);
    combined.set(loud, quiet.length);
    const initialLra = loudnessRange([combined], SAMPLE_RATE);
    const protection = initialLra > 12 ? 0.35 * (initialLra - 12) : 0;
    const result = normalizeLoudness([combined], SAMPLE_RATE, settings({ targetLufs: -16 }));
    const lufs = integratedLufs(result.samples, SAMPLE_RATE);
    expect(Math.abs(lufs - (-16 - protection))).toBeLessThanOrEqual(0.6);
  });

  it("静音输出 LOUDNESS_SILENCE 且不施加增益", () => {
    const silence = new Float32Array(SAMPLE_RATE);
    const result = normalizeLoudness([silence], SAMPLE_RATE, settings());
    expect(result.warnings).toContain("LOUDNESS_SILENCE");
    expect(result.rounds).toHaveLength(0);
    for (const value of result.samples[0] ?? []) {
      expect(value).toBe(0);
    }
  });

  it("已达标信号不改变响度", () => {
    const amplitude = Math.SQRT2 * Math.pow(10, (-16 + 0.691) / 20);
    const input = sine(2, amplitude);
    const result = normalizeLoudness([input], SAMPLE_RATE, settings());
    const lufs = integratedLufs(result.samples, SAMPLE_RATE);
    expect(Math.abs(lufs - -16)).toBeLessThanOrEqual(0.1);
    expect(result.rounds.length).toBeGreaterThanOrEqual(1);
  });

  it("输入不被修改，中止抛出 PROCESS_ABORTED", () => {
    const input = sine(0.5, 0.1);
    const copy = input.slice();
    normalizeLoudness([input], SAMPLE_RATE, settings());
    for (let i = 0; i < input.length; i += 1) {
      expect(input[i]).toBe(copy[i]);
    }
    const controller = new AbortController();
    controller.abort();
    expect(() => normalizeLoudness([input], SAMPLE_RATE, settings(), controller.signal)).toThrow();
  });
});
