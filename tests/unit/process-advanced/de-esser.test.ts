import { describe, expect, it } from "vitest";
import { averagePowerSpectrum } from "../../../src/core/dsp/bands";
import { applyDeEsser, type DeEsserSettings } from "../../../src/core/process/de-esser";

/**
 * 生成双频混合信号。
 *
 * @param sampleRate 采样率
 * @returns 信号
 */
function sibilantSignal(sampleRate: number): Float32Array {
  const length = sampleRate;
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] =
      0.15 * Math.sin((2 * Math.PI * 1000 * i) / sampleRate) + 0.3 * Math.sin((2 * Math.PI * 7000 * i) / sampleRate);
  }
  return output;
}

/**
 * 计算频段能量比例。
 *
 * @param signal 信号
 * @param low 下限
 * @param high 上限
 * @param sampleRate 采样率
 * @returns 能量
 */
function bandEnergy(signal: Float32Array, low: number, high: number, sampleRate: number): number {
  const power = averagePowerSpectrum([signal], 4096);
  const binHz = sampleRate / 4096;
  let total = 0;
  for (let bin = 1; bin < power.length; bin += 1) {
    const frequency = bin * binHz;
    if (frequency >= low && frequency <= high) {
      total += power[bin] ?? 0;
    }
  }
  return total;
}

const SETTINGS: DeEsserSettings = {
  enabled: true,
  frequencyHz: 6500,
  q: 1,
  thresholdDb: -45,
  rangeDb: -12,
  attackSamples: 48,
  releaseSamples: 480,
  mode: "split",
};

describe("高级去齿音", () => {
  it("split 模式降低 5–9kHz 能量且 1–4kHz 下降 ≤ 1dB", () => {
    const input = sibilantSignal(48000);
    const result = applyDeEsser([input], 48000, SETTINGS);
    const beforeHigh = bandEnergy(input, 5000, 9000, 48000);
    const afterHigh = bandEnergy(result.samples[0] ?? new Float32Array(), 5000, 9000, 48000);
    expect(afterHigh).toBeLessThan(beforeHigh);
    const beforeLow = bandEnergy(input, 1000, 4000, 48000);
    const afterLow = bandEnergy(result.samples[0] ?? new Float32Array(), 1000, 4000, 48000);
    const dropDb = 10 * Math.log10(beforeLow / Math.max(afterLow, 1e-12));
    expect(dropDb).toBeLessThanOrEqual(1);
    expect(result.triggers).toBeGreaterThan(0);
    expect(result.maxReductionDb).toBeLessThanOrEqual(12);
  });

  it("sidechain 模式输出有限且触发", () => {
    const input = sibilantSignal(48000);
    const result = applyDeEsser([input], 48000, { ...SETTINGS, mode: "sidechain" });
    expect(result.samples[0]).toHaveLength(input.length);
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
    }
    expect(result.triggers).toBeGreaterThan(0);
  });

  it("旁路时零处理", () => {
    const input = sibilantSignal(8000);
    const result = applyDeEsser([input], 48000, { ...SETTINGS, enabled: false });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
    expect(result.warnings).toEqual([]);
  });
});
