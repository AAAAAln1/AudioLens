import { describe, expect, it } from "vitest";
import { applySaturation, type SaturationSettings } from "../../../src/core/process/saturation";

/**
 * 生成正弦。
 *
 * @param frequency 频率
 * @param sampleRate 采样率
 * @param seconds 时长
 * @param amplitude 幅度
 * @returns 信号
 */
function sine(frequency: number, sampleRate: number, seconds: number, amplitude = 0.5): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return output;
}

const SETTINGS: SaturationSettings = {
  enabled: true,
  type: "tanh",
  driveDb: 6,
  mix: 0.5,
  oversampling: 2,
};

describe("饱和", () => {
  it("mix=0 完全干声", () => {
    const input = sine(1000, 48000, 0.2);
    const result = applySaturation([input], { ...SETTINGS, mix: 0 });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });

  it("10kHz 正弦经过 4× 过采样后输出有限且峰值受限", () => {
    const input = sine(10000, 48000, 0.5);
    const result = applySaturation([input], { ...SETTINGS, type: "tape", mix: 1, oversampling: 4 });
    const output = result.samples[0] ?? new Float32Array();
    let inputPeak = 0;
    let outputPeak = 0;
    for (let i = 0; i < input.length; i += 1) {
      inputPeak = Math.max(inputPeak, Math.abs(input[i] ?? 0));
      outputPeak = Math.max(outputPeak, Math.abs(output[i] ?? 0));
      expect(Number.isFinite(output[i] ?? 0)).toBe(true);
    }
    expect(outputPeak).toBeLessThanOrEqual(inputPeak * Math.pow(10, 2 / 20) + 1e-6);
  });

  it("DC 阻断后后半段均值接近 0", () => {
    const input = sine(300, 48000, 0.5, 0.7);
    const result = applySaturation([input], { ...SETTINGS, type: "tube", mix: 1, oversampling: 1 });
    const output = result.samples[0] ?? new Float32Array();
    let sum = 0;
    let count = 0;
    for (let i = Math.floor(output.length / 2); i < output.length; i += 1) {
      sum += output[i] ?? 0;
      count += 1;
    }
    expect(Math.abs(sum / Math.max(1, count))).toBeLessThan(0.01);
  });

  it("旁路时零处理", () => {
    const input = sine(1000, 8000, 0.1);
    const result = applySaturation([input], { ...SETTINGS, enabled: false });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });
});
