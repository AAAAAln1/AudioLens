import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { measurePerformance } from "../../src/core/measure/performance";

const SAMPLE_RATE = 48000;

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

describe("演奏性测量", () => {
  it("clicks-regular 的 regularityFlag 为 true", () => {
    const fixture = loadFixture("clicks-regular.wav");
    const result = measurePerformance(fixture.samples, fixture.sampleRate);
    expect(result.onsetCount).toBeGreaterThan(4);
    expect(result.intervalCv).toBeLessThan(0.05);
    expect(result.sectionEnergyRangeDb).toBeLessThan(2.0);
    expect(result.regularityFlag).toBe(true);
  });

  it("clicks-varied 的 regularityFlag 为 false", () => {
    const fixture = loadFixture("clicks-varied.wav");
    const result = measurePerformance(fixture.samples, fixture.sampleRate);
    expect(result.regularityFlag).toBe(false);
  });

  it("稳态正弦无 onset，间隔 CV 为 1", () => {
    const fixture = loadFixture("sine-1k.wav");
    const result = measurePerformance([fixture.samples[0] ?? new Float32Array(0)], fixture.sampleRate);
    expect(result.onsetCount).toBe(0);
    expect(result.intervalCv).toBe(1);
    expect(result.regularityFlag).toBe(false);
  });

  it("静音输出全零结果", () => {
    const fixture = loadFixture("silence.wav");
    const result = measurePerformance(fixture.samples, fixture.sampleRate);
    expect(result.onsetCount).toBe(0);
    expect(result.intervalCv).toBe(1);
    expect(result.sectionEnergyRangeDb).toBe(0);
    expect(result.regularityFlag).toBe(false);
  });

  it("空输入与短输入安全", () => {
    const empty = measurePerformance([new Float32Array(0)], SAMPLE_RATE);
    expect(empty.onsetCount).toBe(0);
    const short = measurePerformance([new Float32Array(64)], SAMPLE_RATE);
    expect(Number.isFinite(short.intervalCv)).toBe(true);
    expect(Number.isFinite(short.sectionEnergyRangeDb)).toBe(true);
    expect(() => measurePerformance([new Float32Array(16)], 0)).toThrow();
  });
});
