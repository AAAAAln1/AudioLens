import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { declip, measureThd } from "../../src/core/process/declip";

const SAMPLE_RATE = 48000;

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

/** 生成正弦。 */
function sine(seconds: number, amplitude: number, frequency = 1000): Float32Array {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
  }
  return output;
}

describe("Declip", () => {
  it("低于满刻度的削波信号 THD 改善量 ≥ 6 dB", () => {
    const source = sine(2, 1.0);
    const clipped = source.map((value) => Math.max(-0.8, Math.min(0.8, value)));
    const result = declip([clipped], 0.79);
    expect(result.repairedSamples).toBeGreaterThan(0);
    expect(result.thdImprovementDb).toBeGreaterThanOrEqual(6);
    expect(result.warnings.some((warning) => warning.startsWith("DECLIP_THD_IMPROVEMENT_"))).toBe(true);
  });

  it("满刻度削波夹具可修复样本且不产生非法值", () => {
    const fixture = loadFixture("clipped.wav");
    const result = declip(fixture.samples, 0.9985);
    expect(result.repairedSamples).toBeGreaterThan(0);
    expect(Number.isFinite(result.thdImprovementDb)).toBe(true);
    for (const channel of result.samples) {
      for (const value of channel) {
        expect(Number.isFinite(value)).toBe(true);
        expect(Math.abs(value)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("长 run 跳过并写入 DECLIP_SKIPPED_LONG_RUN", () => {
    const signal = sine(0.2, 0.1);
    for (let i = 1000; i < 1000 + 100; i += 1) {
      signal[i] = 1;
    }
    const result = declip([signal], 0.9985);
    expect(result.warnings).toContain("DECLIP_SKIPPED_LONG_RUN");
    expect(result.samples[0]?.[1050]).toBe(1);
  });

  it("边界 run 跳过并写入 DECLIP_BOUNDARY_SKIPPED", () => {
    const signal = sine(0.1, 0.1);
    for (let i = 0; i < 5; i += 1) {
      signal[i] = 1;
    }
    const result = declip([signal], 0.9985);
    expect(result.warnings).toContain("DECLIP_BOUNDARY_SKIPPED");
  });

  it("无削波时不修改并返回零修复", () => {
    const signal = sine(0.2, 0.2);
    const copy = signal.slice();
    const result = declip([signal], 0.9985);
    expect(result.repairedSamples).toBe(0);
    expect(result.warnings).toHaveLength(0);
    for (let i = 0; i < signal.length; i += 1) {
      expect(result.samples[0]?.[i]).toBe(copy[i]);
      expect(signal[i]).toBe(copy[i]);
    }
  });

  it("measureThd 对静音返回 -120", () => {
    expect(measureThd([new Float32Array(SAMPLE_RATE)])).toBe(-120);
  });

  it("中止抛出 PROCESS_ABORTED", () => {
    const controller = new AbortController();
    controller.abort();
    expect(() => declip([sine(0.1, 0.5)], 0.9985, controller.signal)).toThrow();
  });
});
