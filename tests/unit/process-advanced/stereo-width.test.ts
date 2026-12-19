import { describe, expect, it } from "vitest";
import { applyStereoWidth, type StereoWidthSettings } from "../../../src/core/process/stereo-width";

/**
 * 生成立体声信号。
 *
 * @param sampleRate 采样率
 * @param width 侧信号比例
 * @returns 声道
 */
function stereo(sampleRate: number, width: number): Float32Array[] {
  const length = sampleRate;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const mid = 0.3 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    const side = width * 0.3 * Math.sin((2 * Math.PI * 880 * i) / sampleRate);
    left[i] = mid + side;
    right[i] = mid - side;
  }
  return [left, right];
}

/**
 * 计算 Side/Mid 比。
 *
 * @param left 左
 * @param right 右
 * @returns dB
 */
function sideMidDb(left: Float32Array, right: Float32Array): number {
  let side = 0;
  let mid = 0;
  for (let i = 0; i < left.length; i += 1) {
    const s = ((left[i] ?? 0) - (right[i] ?? 0)) / 2;
    const m = ((left[i] ?? 0) + (right[i] ?? 0)) / 2;
    side += s * s;
    mid += m * m;
  }
  return 10 * Math.log10(Math.max(side, 1e-12) / Math.max(mid, 1e-12));
}

const SETTINGS: StereoWidthSettings = {
  enabled: true,
  widthPercent: 100,
  monoBelowHz: 120,
  lowWidthPercent: 100,
  midWidthPercent: 100,
  highWidthPercent: 100,
  correlationGuard: true,
};

describe("立体声宽度", () => {
  it("100% 宽度近似透明且单声道折叠损失 ≤ 1dB", () => {
    const [left, right] = stereo(48000, 0.5);
    if (!left || !right) {
      throw new Error("信号生成失败");
    }
    const result = applyStereoWidth([left, right], 48000, SETTINGS);
    expect(result.samples).toHaveLength(2);
    expect(result.monoLossDb).toBeLessThanOrEqual(1);
    expect(Math.abs(result.correlationAfter - result.correlationBefore)).toBeLessThan(0.1);
  });

  it("200% 宽度提升 Side/Mid 比", () => {
    const [left, right] = stereo(48000, 0.4);
    if (!left || !right) {
      throw new Error("信号生成失败");
    }
    const before = sideMidDb(left, right);
    const result = applyStereoWidth([left, right], 48000, { ...SETTINGS, widthPercent: 200, correlationGuard: false });
    const after = sideMidDb(result.samples[0] ?? left, result.samples[1] ?? right);
    expect(after).toBeGreaterThan(before);
  });

  it("相关度保护在低相关度时限制加宽", () => {
    const length = 4800;
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      left[i] = 0.3 * Math.sin((2 * Math.PI * 500 * i) / 48000);
      right[i] = -0.3 * Math.sin((2 * Math.PI * 500 * i) / 48000);
    }
    const result = applyStereoWidth([left, right], 48000, { ...SETTINGS, widthPercent: 200 });
    expect(result.warnings).toContain("STEREO_CORRELATION_GUARD");
  });

  it("单声道输入旁路", () => {
    const input = new Float32Array(4800).fill(0.1);
    const result = applyStereoWidth([input], 48000, SETTINGS);
    expect(result.warnings).toContain("STEREO_MONO_BYPASS");
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });
});
