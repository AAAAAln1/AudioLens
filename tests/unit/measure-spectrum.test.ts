import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { measure } from "../../src/core/measure/index";
import { measureSpectrum } from "../../src/core/measure/spectrum";

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

describe("频谱测量", () => {
  it("mud-bump 的 mudDb > 6", () => {
    const fixture = loadFixture("mud-bump.wav");
    const result = measureSpectrum(fixture.samples, fixture.sampleRate);
    expect(result.mudDb).toBeGreaterThan(6.0);
  });

  it("harsh-bump 的 harshDb > 4", () => {
    const fixture = loadFixture("harsh-bump.wav");
    const result = measureSpectrum(fixture.samples, fixture.sampleRate);
    expect(result.harshDb).toBeGreaterThan(4.0);
  });

  it("hf-cut 的 hfCutoffHz < 16000", () => {
    const fixture = loadFixture("hf-cut.wav");
    const result = measureSpectrum(fixture.samples, fixture.sampleRate);
    expect(result.hfCutoffHz).toBeLessThan(16000);
  });

  it("17 段字段完整且为有限值", () => {
    const fixture = loadFixture("sine-1k.wav");
    const result = measureSpectrum(fixture.samples, fixture.sampleRate);
    expect(result.bands).toHaveLength(17);
    let previousHigh = result.bands[0]?.lowHz ?? 0;
    for (const band of result.bands) {
      expect(band.lowHz).toBe(previousHigh);
      expect(band.highHz).toBeGreaterThan(band.lowHz);
      previousHigh = band.highHz;
      expect(Number.isFinite(band.energyDb)).toBe(true);
      expect(Number.isFinite(band.deviationDb)).toBe(true);
    }
    expect(Number.isFinite(result.mudDb)).toBe(true);
    expect(Number.isFinite(result.harshDb)).toBe(true);
    expect(Number.isFinite(result.lowNullDb)).toBe(true);
    expect(result.lowNullDb).toBeGreaterThanOrEqual(0);
  });

  it("mud-bump 检测到 40–300Hz 共振且字段有限", () => {
    const fixture = loadFixture("mud-bump.wav");
    const result = measureSpectrum(fixture.samples, fixture.sampleRate);
    expect(result.resonances.length).toBeGreaterThan(0);
    for (const resonance of result.resonances) {
      expect(Number.isFinite(resonance.frequencyHz)).toBe(true);
      expect(Number.isFinite(resonance.gainDb)).toBe(true);
      expect(Number.isFinite(resonance.q)).toBe(true);
    }
  });
});

describe("measure() 聚合", () => {
  it("返回完整、可序列化、无 NaN 的结果", () => {
    const fixture = loadFixture("clicks-regular.wav");
    const original = fixture.samples[0]?.slice();
    const result = measure(fixture.samples, fixture.sampleRate);
    expect(result.schemaVersion).toBe(1);
    expect(result.sampleRate).toBe(fixture.sampleRate);
    expect(result.channels).toBe(2);
    expect(result.samplesPerChannel).toBe(fixture.samples[0]?.length);
    const json = JSON.stringify(result);
    expect(json.includes("null")).toBe(false);
    expect(json.includes("NaN")).toBe(false);
    const serialized = JSON.parse(json) as Record<string, unknown>;
    for (const key of [
      "peakDb",
      "rmsDb",
      "crestDb",
      "lufs",
      "lra",
      "truePeakDbtp",
      "correlation",
      "sideMidDb",
      "silenceRatio",
      "mudDb",
      "harshDb",
      "lowNullDb",
      "hfCutoffHz",
    ]) {
      expect(Number.isFinite(serialized[key] as number)).toBe(true);
    }
    if (original) {
      for (let i = 0; i < original.length; i += 1) {
        expect(fixture.samples[0]?.[i]).toBe(original[i]);
      }
    }
  });

  it("单声道输入 correlation 为 1 且结果有限", () => {
    const fixture = loadFixture("sine-1k.wav");
    const result = measure([fixture.samples[0] ?? new Float32Array(0)], fixture.sampleRate);
    expect(result.channels).toBe(1);
    expect(result.correlation).toBe(1);
    expect(Number.isFinite(result.lufs)).toBe(true);
  });

  it("静音结果使用 -120 哨兵且无 NaN", () => {
    const fixture = loadFixture("silence.wav");
    const result = measure(fixture.samples, fixture.sampleRate);
    expect(result.lufs).toBe(-120);
    expect(result.truePeakDbtp).toBe(-120);
    expect(result.silenceRatio).toBe(1);
  });

  it("非法声道数与采样率抛出类型化错误，且不再有固定长度上限", () => {
    const channel = new Float32Array(100);
    expect(() => measure([channel, channel, channel], 48000)).toThrow();
    expect(() => measure([channel], 4000)).toThrow();
    expect(() => measure([channel], 200000)).toThrow();
    // P0：旧上限 maxInputSamplesPerChannel=8,640,000 已删除；超长输入应正常测量而非拒绝。
    const previouslyOversized = new Float32Array(8640001);
    const result = measure([previouslyOversized], 48000);
    expect(result.samplesPerChannel).toBe(8640001);
  });
});
