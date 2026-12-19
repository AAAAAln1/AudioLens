import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { measureStereo } from "../../src/core/measure/stereo";

const SAMPLE_RATE = 48000;

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

/** 生成正弦。 */
function sine(seconds: number, amplitude: number, frequency = 440): Float32Array {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
  }
  return output;
}

describe("立体声测量", () => {
  it("相关立体声 correlation > 0.9", () => {
    const fixture = loadFixture("mud-bump.wav");
    const result = measureStereo(fixture.samples);
    expect(result.correlation).toBeGreaterThan(0.9);
  });

  it("反相立体声 correlation < -0.9", () => {
    const left = sine(0.5, 0.4);
    const right = new Float32Array(left.length);
    for (let i = 0; i < left.length; i += 1) {
      right[i] = -(left[i] ?? 0);
    }
    const result = measureStereo([left, right]);
    expect(result.correlation).toBeLessThan(-0.9);
  });

  it("单声道 correlation 为 1、sideMidDb 为 -120", () => {
    const result = measureStereo([sine(0.2, 0.3)]);
    expect(result.correlation).toBe(1);
    expect(result.sideMidDb).toBe(-120);
  });

  it("完全相同的双声道 sideMidDb 为 -120", () => {
    const signal = sine(0.2, 0.3);
    const result = measureStereo([signal, signal]);
    expect(result.correlation).toBeCloseTo(1, 10);
    expect(result.sideMidDb).toBe(-120);
  });

  it("单侧信号 sideMidDb 约等于 0 dB", () => {
    const left = sine(0.2, 0.3);
    const right = new Float32Array(left.length);
    const result = measureStereo([left, right]);
    expect(Math.abs(result.sideMidDb)).toBeLessThan(0.01);
    expect(result.correlation).toBe(1);
  });

  it("空输入与缺失声道安全返回", () => {
    expect(measureStereo([]).correlation).toBe(1);
    expect(measureStereo([new Float32Array(0), new Float32Array(0)]).correlation).toBe(1);
    expect(measureStereo([new Float32Array(0), new Float32Array(0)]).sideMidDb).toBe(-120);
  });
});
