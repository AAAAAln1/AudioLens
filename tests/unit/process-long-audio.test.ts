import { describe, expect, it } from "vitest";
import { measure } from "../../src/core/measure/index";
import { createDefaultState } from "../../src/core/params/defaults";
import { process as processChain } from "../../src/core/process/chain";

const SAMPLE_RATE = 48000;

/**
 * 生成长音频信号。
 *
 * @param seconds 时长
 * @returns 声道
 */
function signal(seconds: number): Float32Array[] {
  const length = SAMPLE_RATE * seconds;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const time = i / SAMPLE_RATE;
    left[i] = 0.2 * Math.sin(2 * Math.PI * 220 * time) + 0.05 * Math.sin(2 * Math.PI * 880 * time);
    right[i] = 0.18 * Math.sin(2 * Math.PI * 220 * time + 0.2);
  }
  return [left, right];
}

describe("长音频处理", () => {
  it("10 秒输入完成处理且内存低于 512MB", async () => {
    const samples = signal(10);
    const metricsBefore = measure(samples, SAMPLE_RATE);
    const result = await processChain(samples, SAMPLE_RATE, createDefaultState(), undefined, undefined, {
      metricsBefore,
    });
    expect(result.samples[0]?.length).toBe(samples[0]?.length);
    expect(result.stages).toHaveLength(13);
    expect(Number.isFinite(result.metricsAfter.lufs)).toBe(true);
    expect(process.memoryUsage().heapUsed).toBeLessThan(536870912);
  }, 120000);

  it("30 秒输入完成处理且内存低于 512MB", async () => {
    const samples = signal(30);
    const metricsBefore = measure(samples, SAMPLE_RATE);
    const result = await processChain(samples, SAMPLE_RATE, createDefaultState(), undefined, undefined, {
      metricsBefore,
    });
    expect(result.samples[0]?.length).toBe(samples[0]?.length);
    expect(result.stages).toHaveLength(13);
    expect(result.deterministicFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(process.memoryUsage().heapUsed).toBeLessThan(536870912);
  }, 180000);
});
