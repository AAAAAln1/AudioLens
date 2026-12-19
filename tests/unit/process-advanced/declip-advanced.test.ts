import { describe, expect, it } from "vitest";
import { declipAdvanced, type DeclipAdvancedSettings } from "../../../src/core/process/declip-advanced";

/**
 * 生成削波正弦。
 *
 * @param sampleRate 采样率
 * @param seconds 时长
 * @returns 信号
 */
function clippedSine(sampleRate: number, seconds: number): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const value = 1.4 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
    output[i] = Math.max(-1, Math.min(1, value));
  }
  return output;
}

const SETTINGS: DeclipAdvancedSettings = {
  mode: "cubic",
  maxRun: 64,
  arOrder: 8,
  blend: 1,
  clippingLevel: 0.9985,
};

describe("高级 Declip", () => {
  it("cubic 修复短 run 且不产生新削波", () => {
    const input = clippedSine(48000, 0.5);
    const result = declipAdvanced([input], SETTINGS);
    expect(result.repairedSamples).toBeGreaterThan(0);
    const before = input.filter((value) => Math.abs(value) >= 0.9985).length;
    const after = (result.samples[0] ?? new Float32Array()).filter((value) => Math.abs(value) >= 0.9985).length;
    expect(after).toBeLessThan(before);
    expect(result.thdImprovementDb).toBeGreaterThanOrEqual(0);
  });

  it("AR 模式输出有限", () => {
    const input = clippedSine(48000, 0.2);
    const result = declipAdvanced([input], { ...SETTINGS, mode: "ar", arOrder: 4 });
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
      expect(Math.abs(sample)).toBeLessThanOrEqual(1);
    }
  });

  it("长 run 跳过并告警", () => {
    const input = new Float32Array(2000).fill(1);
    input[0] = 0;
    const result = declipAdvanced([input], { ...SETTINGS, maxRun: 16 });
    expect(result.warnings).toContain("DECLIP_SKIPPED_LONG_RUN");
    expect(result.repairedSamples).toBe(0);
  });
});
