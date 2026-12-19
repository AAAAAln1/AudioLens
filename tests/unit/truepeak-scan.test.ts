import { describe, expect, it } from "vitest";
import { truePeakDbtp } from "../../src/core/dsp/truepeak";
import { buildKernel } from "../../src/core/measure/streaming-resampler";
import { StreamingTruePeak } from "../../src/core/measure/streaming-truepeak";

const kernels = [0.25, 0.5, 0.75].map((phase) => buildKernel(0.5, phase));

/** 用逐相标量循环计算全窗口参考值，独立于生产扫描。 */
function reference(signal: Float32Array | Float64Array): number {
  let peak = 0;
  for (let n = 0; n < signal.length; n += 1) {
    peak = Math.max(peak, Math.abs(signal[n]!));
    for (const kernel of kernels) {
      let sum = 0;
      for (let k = -15; k <= 16; k += 1) {
        sum += (signal[n + k] ?? 0) * kernel[k + 15]!;
      }
      peak = Math.max(peak, Math.abs(sum));
    }
  }
  return 20 * Math.log10(peak);
}

function stream(signal: Float32Array, size: number): number {
  const meter = new StreamingTruePeak(1);
  for (let offset = 0; offset < signal.length; offset += size) {
    meter.push([signal.subarray(offset, offset + size)]);
  }
  return meter.finish();
}

describe("真峰值插值逐位回归", () => {
  it.each([0, 1, 15, 16, 17, 31, 32, 33, 129])("长度 %i 的边界与跨块累加", (length) => {
    const x = Float64Array.from({ length }, (_, i) => Math.sin(i * 1.71 + 0.83));
    const y = Float32Array.from(x);
    expect(truePeakDbtp([x], 48000)).toBe(reference(x));
    const expected = reference(y);
    expect(truePeakDbtp([y], 48000)).toBe(expected);
    for (const size of [1, 7, 16, 33, 256]) expect(stream(y, size)).toBe(expected);
  });

  it.each([
    [0, 0.48, false, false],
    [0, 0.6, false, true],
    [0, 0.71, true, true],
    [20, 0.48, true, false],
  ] as const)("首峰位置 %i，远端幅度 %f 保留各自预筛", (position, level, whole, streamed) => {
    const x = new Float32Array(96);
    x[position] = 1;
    // 使远端半相位的各抽头同向贡献，放大预筛差异。
    for (let i = 0; i < 32; i += 1) x[48 + i] = level * (-1) ** Math.floor(Math.abs(i - 15.5));
    const full = reference(x);
    expect(full).toBeGreaterThan(0);
    expect(truePeakDbtp([x], 48000)).toBe(whole ? full : 0);
    expect(stream(x, 13)).toBe(streamed ? full : 0);
  });
});
