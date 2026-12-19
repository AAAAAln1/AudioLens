import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { truePeakDbtp } from "../../src/core/dsp/truepeak";

const SAMPLE_RATE = 48000;

/** 生成正弦。 */
function sine(seconds: number, amplitude: number, frequency = 1000, sampleRate = SAMPLE_RATE): Float32Array {
  const length = Math.floor(seconds * sampleRate);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return output;
}

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

interface ReferenceEntry {
  integratedLufs: number | null;
  lra: number | null;
  truePeakDbtp: number | null;
}

describe("True Peak", () => {
  it("0.5 幅度正弦为 -6.02 dBTP ± 0.1", () => {
    const signal = sine(0.5, 0.5);
    const peak = truePeakDbtp([signal], SAMPLE_RATE);
    expect(Math.abs(peak - -6.0206)).toBeLessThanOrEqual(0.1);
  });

  it("双声道取最大值", () => {
    const loud = sine(0.5, 0.5);
    const quiet = sine(0.5, 0.3);
    const peak = truePeakDbtp([quiet, loud], SAMPLE_RATE);
    expect(Math.abs(peak - -6.0206)).toBeLessThanOrEqual(0.1);
  });

  it("静音返回 -Infinity", () => {
    expect(truePeakDbtp([new Float32Array(4800)], SAMPLE_RATE)).toBe(-Infinity);
  });

  it("非法采样率抛出异常", () => {
    expect(() => truePeakDbtp([new Float32Array(10)], 0)).toThrow();
  });

  it("输入数组不被修改", () => {
    const signal = sine(0.2, 0.4);
    const copy = signal.slice();
    truePeakDbtp([signal], SAMPLE_RATE);
    for (let i = 0; i < signal.length; i += 1) {
      expect(signal[i]).toBe(copy[i]);
    }
  });

  it("与 ffmpeg 参考值误差 ≤ 0.3 dB", () => {
    const reference = JSON.parse(
      fs.readFileSync(path.resolve("tests/fixtures/reference/ebur128.json"), "utf8"),
    ) as Record<string, ReferenceEntry>;
    for (const [name, entry] of Object.entries(reference)) {
      const fixture = loadFixture(name);
      const peak = truePeakDbtp(fixture.samples, fixture.sampleRate);
      if (entry.truePeakDbtp === null) {
        expect(peak).toBe(-Infinity);
        continue;
      }
      expect(Number.isFinite(peak)).toBe(true);
      expect(Math.abs(peak - entry.truePeakDbtp)).toBeLessThanOrEqual(0.3);
    }
  });
});
