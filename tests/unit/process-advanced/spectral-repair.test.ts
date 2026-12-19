import { describe, expect, it } from "vitest";
import { applyDenoise, type DenoiseSettings } from "../../../src/core/process/denoise";
import { applyDereverb, type DereverbSettings } from "../../../src/core/process/dereverb";

/**
 * 生成带噪正弦（确定性 LCG 噪声）。
 *
 * @param sampleRate 采样率
 * @param seconds 时长
 * @param noiseLevel 噪声幅度
 * @returns 信号
 */
function noisySine(sampleRate: number, seconds: number, noiseLevel: number): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const output = new Float32Array(length);
  let seed = 123456789;
  for (let i = 0; i < length; i += 1) {
    seed = (1103515245 * seed + 12345) % 2147483648;
    const noise = (seed / 2147483648 - 0.5) * 2 * noiseLevel;
    output[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sampleRate) + noise;
  }
  return output;
}

const DENOISE_SETTINGS: DenoiseSettings = {
  enabled: true,
  mode: "spectral",
  oversubtraction: 1.5,
  floorDb: -12,
  maxReductionDb: 12,
  noisePercentile: 10,
};

const DEREVERB_SETTINGS: DereverbSettings = {
  enabled: true,
  maxReductionDb: 6,
  decayBias: 0.5,
  earlyPreserveSamples: 960,
  mode: "spectral",
};

describe("降噪", () => {
  it("噪声底下降且输出有限", () => {
    const input = noisySine(48000, 1, 0.05);
    const result = applyDenoise([input], DENOISE_SETTINGS);
    expect(result.noiseFloorAfterDb).toBeLessThanOrEqual(result.noiseFloorBeforeDb + 0.01);
    expect(result.samples[0]).toHaveLength(input.length);
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
    }
    expect(result.warnings.some((warning) => warning.startsWith("DENOISE_MAX_"))).toBe(true);
  });

  it("Wiener 模式与短输入回退", () => {
    const input = noisySine(48000, 0.5, 0.05);
    const wiener = applyDenoise([input], { ...DENOISE_SETTINGS, mode: "wiener" });
    expect(wiener.samples[0]).toHaveLength(input.length);
    const short = applyDenoise([new Float32Array(256).fill(0.1)], DENOISE_SETTINGS);
    expect(short.warnings).toContain("DENOISE_SKIPPED_SHORT_INPUT");
  });

  it("旁路时零处理", () => {
    const input = noisySine(8000, 0.1, 0.02);
    const result = applyDenoise([input], { ...DENOISE_SETTINGS, enabled: false });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });
});

describe("去混响", () => {
  it("衰减不超过上限且输出有限", () => {
    const input = noisySine(48000, 0.5, 0.02);
    const result = applyDereverb([input], DEREVERB_SETTINGS);
    expect(result.maxReductionDb).toBeLessThanOrEqual(6 + 1e-6);
    expect(result.samples[0]).toHaveLength(input.length);
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
    }
  });

  it("单声道 coherence 模式回退并告警", () => {
    const input = noisySine(16000, 0.2, 0.02);
    const result = applyDereverb([input], { ...DEREVERB_SETTINGS, mode: "coherence" });
    expect(result.warnings).toContain("DEREVERB_COHERENCE_REQUIRES_STEREO");
  });

  it("旁路时零处理", () => {
    const input = noisySine(8000, 0.1, 0.02);
    const result = applyDereverb([input], { ...DEREVERB_SETTINGS, enabled: false });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });
});
