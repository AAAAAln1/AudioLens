import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { integratedLufs, loudnessRange, truePeakDbtp } from "../../src/core/dsp/loudness";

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

describe("响度（LUFS/LRA）", () => {
  it("1kHz 正弦响度为 -20 LUFS ± 0.1", () => {
    const signal = sine(2, 0.1414213562373095);
    const lufs = integratedLufs([signal], SAMPLE_RATE);
    expect(Math.abs(lufs - -20)).toBeLessThanOrEqual(0.1);
  });

  it("静音输出 -Infinity，LRA 为 0", () => {
    const silence = new Float32Array(SAMPLE_RATE * 2);
    expect(integratedLufs([silence], SAMPLE_RATE)).toBe(-Infinity);
    expect(loudnessRange([silence], SAMPLE_RATE)).toBe(0);
  });

  it("双声道同信号比单声道高 3.01 dB（BS.1770 双声道能量相加）", () => {
    const signal = sine(2, 0.2);
    const mono = integratedLufs([signal], SAMPLE_RATE);
    const stereo = integratedLufs([signal, signal], SAMPLE_RATE);
    expect(Math.abs(stereo - mono - 3.0103)).toBeLessThanOrEqual(0.01);
  });

  it("稳态正弦 LRA 为 0", () => {
    const signal = sine(10, 0.2);
    expect(loudnessRange([signal], SAMPLE_RATE)).toBeCloseTo(0, 3);
  });

  it("两段电平的 LRA 明显大于 5 LU", () => {
    const quiet = sine(4, 0.05);
    const loud = sine(4, 0.5);
    const combined = new Float32Array(quiet.length + loud.length);
    combined.set(quiet, 0);
    combined.set(loud, quiet.length);
    const lra = loudnessRange([combined], SAMPLE_RATE);
    expect(lra).toBeGreaterThan(5);
  });

  it("44.1kHz 输入先重采样再计算，误差 ≤ 0.2 LU", () => {
    const signal = sine(2, 0.1414213562373095, 1000, 44100);
    const lufs = integratedLufs([signal], 44100);
    expect(Math.abs(lufs - -20)).toBeLessThanOrEqual(0.2);
  });

  it("与 ffmpeg ebur128 参考值一致（LUFS ≤0.2，LRA ≤0.3）", () => {
    const reference = JSON.parse(
      fs.readFileSync(path.resolve("tests/fixtures/reference/ebur128.json"), "utf8"),
    ) as Record<string, ReferenceEntry>;
    for (const [name, entry] of Object.entries(reference)) {
      const fixture = loadFixture(name);
      if (name === "silence.wav") {
        expect(integratedLufs(fixture.samples, fixture.sampleRate)).toBe(-Infinity);
        continue;
      }
      const lufs = integratedLufs(fixture.samples, fixture.sampleRate);
      const lra = loudnessRange(fixture.samples, fixture.sampleRate);
      expect(entry.integratedLufs).not.toBeNull();
      expect(Math.abs(lufs - (entry.integratedLufs ?? 0))).toBeLessThanOrEqual(0.2);
      expect(Math.abs(lra - (entry.lra ?? 0))).toBeLessThanOrEqual(0.3);
    }
  });

  it("loudness 模块重导出 truePeakDbtp", () => {
    const signal = sine(0.2, 0.5);
    const peak = truePeakDbtp([signal], SAMPLE_RATE);
    expect(Math.abs(peak - -6.0206)).toBeLessThanOrEqual(0.1);
  });
});
