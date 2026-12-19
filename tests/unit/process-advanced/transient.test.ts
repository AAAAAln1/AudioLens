import { describe, expect, it } from "vitest";
import { applyTransient } from "../../../src/core/process/transient";

/**
 * 生成鼓点式信号：短促脉冲 + 低电平延音。
 *
 * @param sampleRate 采样率
 * @returns 信号
 */
function percussive(sampleRate: number): Float32Array {
  const length = sampleRate;
  const output = new Float32Array(length);
  for (let burst = 0; burst < 4; burst += 1) {
    const start = burst * Math.floor(sampleRate / 4);
    for (let i = 0; i < 480; i += 1) {
      output[start + i] = 0.6 * Math.exp(-i / 120) * Math.sin((2 * Math.PI * 120 * i) / sampleRate);
    }
  }
  return output;
}

describe("瞬态整形", () => {
  it("attack 增益生效且峰值不超过输入 +1dB", () => {
    const input = percussive(48000);
    const result = applyTransient([input], {
      enabled: true,
      attackDb: 6,
      sustainDb: -6,
      sensitivity: 0.5,
      fastSamples: 48,
      slowSamples: 960,
    });
    const output = result.samples[0] ?? new Float32Array();
    let inputPeak = 0;
    let outputPeak = 0;
    for (let i = 0; i < input.length; i += 1) {
      inputPeak = Math.max(inputPeak, Math.abs(input[i] ?? 0));
      outputPeak = Math.max(outputPeak, Math.abs(output[i] ?? 0));
    }
    expect(result.appliedAttackDb).toBe(6);
    expect(outputPeak).toBeLessThanOrEqual(inputPeak * Math.pow(10, 1 / 20) + 1e-6);
    expect(result.warnings).toContain("TRANSIENT_PEAK_LIMITED");
  });

  it("旁路时零处理", () => {
    const input = percussive(8000);
    const result = applyTransient([input], {
      enabled: false,
      attackDb: 6,
      sustainDb: 6,
      sensitivity: 1,
      fastSamples: 48,
      slowSamples: 960,
    });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });
});
