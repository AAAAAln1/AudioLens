/**
 * 饱和查表 tanh：与 Math.tanh 参考实现逐样本对比，误差必须可忽略。
 */
import { describe, expect, it } from "vitest";
import { applySaturation, type SaturationSettings } from "../../../src/core/process/saturation";

/**
 * 参考整形（Math.tanh）。
 *
 * @param value 输入
 * @param type 类型
 * @returns 输出
 */
function referenceShape(value: number, type: SaturationSettings["type"]): number {
  if (type === "tube") {
    return Math.tanh(value) + 0.15 * Math.tanh(2 * value);
  }
  if (type === "tape") {
    return Math.tanh(value * 0.8) + 0.1 * value;
  }
  return Math.tanh(value);
}

/**
 * 参考饱和实现（与生产实现同结构，仅 tanh 使用 Math.tanh）。
 *
 * @param channel 输入
 * @param settings 设置
 * @returns 输出
 */
function referenceSaturation(channel: Float32Array, settings: SaturationSettings): Float32Array {
  const drive = Math.pow(10, Math.max(0, Math.min(12, settings.driveDb)) / 20);
  const mix = Math.max(0, Math.min(1, settings.mix));
  const output = new Float32Array(channel.length);
  let previousInput = 0;
  let previousOutput = 0;
  for (let index = 0; index < channel.length; index += 1) {
    const dry = channel[index] ?? 0;
    const wet = Math.fround(referenceShape(dry * drive, settings.type));
    const mixed = dry * (1 - mix) + wet * mix;
    const blocked = mixed - previousInput + 0.995 * previousOutput;
    previousInput = mixed;
    previousOutput = blocked;
    output[index] = blocked;
  }
  return output;
}

describe("饱和 tanh 查表精度", () => {
  const input = new Float32Array(2048);
  for (let index = 0; index < input.length; index += 1) {
    input[index] = 0.95 * Math.sin((2 * Math.PI * 997 * index) / 48000);
  }

  for (const type of ["tanh", "tape", "tube"] as const) {
    it(`${type} 与 Math.tanh 参考实现误差 < 1e-4`, () => {
      const settings: SaturationSettings = {
        enabled: true,
        type,
        driveDb: 4,
        mix: 0.8,
        oversampling: 1,
      };
      const actual = applySaturation([input], settings).samples[0];
      const expected = referenceSaturation(input, settings);
      expect(actual).toBeDefined();
      let maxDiff = 0;
      for (let index = 0; index < input.length; index += 1) {
        maxDiff = Math.max(maxDiff, Math.abs((actual?.[index] ?? 0) - (expected[index] ?? 0)));
      }
      expect(maxDiff).toBeLessThan(1e-4);
    });
  }

  it("过采样路径输出有限且峰值受限", () => {
    const settings: SaturationSettings = {
      enabled: true,
      type: "tanh",
      driveDb: 6,
      mix: 1,
      oversampling: 4,
    };
    const output = applySaturation([input], settings).samples[0];
    expect(output).toBeDefined();
    for (const value of output ?? []) {
      expect(Number.isFinite(value)).toBe(true);
      expect(Math.abs(value)).toBeLessThanOrEqual(1);
    }
  });
});
