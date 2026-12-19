import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav, type WavData } from "../../src/core/audio/wav";
import { measureArtifacts } from "../../src/core/measure/artifacts";

/** 读取夹具。 */
function loadFixture(name: string): WavData {
  const buffer = fs.readFileSync(path.resolve("tests/fixtures/input", name));
  return decodeWav(new Uint8Array(buffer));
}

describe("伪影测量", () => {
  it("clipped 夹具检测到削波且统计为整数", () => {
    const fixture = loadFixture("clipped.wav");
    const result = measureArtifacts(fixture.samples);
    expect(result.clipping.count).toBeGreaterThan(0);
    expect(Number.isInteger(result.clipping.count)).toBe(true);
    expect(result.clipping.longestRun).toBeGreaterThan(0);
    expect(Number.isInteger(result.clipping.longestRun)).toBe(true);
    expect(result.clipping.ratio).toBeGreaterThan(0);
    expect(result.clipping.ratio).toBeLessThanOrEqual(1);
  });

  it("dc-offset 夹具的 maxAbs > 0.001 且左声道均值约为 0.02", () => {
    const fixture = loadFixture("dc-offset.wav");
    const result = measureArtifacts(fixture.samples);
    expect(result.dcOffset.maxAbs).toBeGreaterThan(0.001);
    expect(Math.abs(result.dcOffset.left - 0.02)).toBeLessThan(0.001);
    expect(result.dcOffset.right).toBe(0);
  });

  it("静音夹具静音比例为 1", () => {
    const fixture = loadFixture("silence.wav");
    const result = measureArtifacts(fixture.samples);
    expect(result.silenceRatio).toBe(1);
    expect(result.clipping.count).toBe(0);
    expect(result.dcOffset.maxAbs).toBe(0);
  });

  it("正常信号静音比例为 0，双声道 DC 分别统计", () => {
    const fixture = loadFixture("sine-1k.wav");
    const result = measureArtifacts([fixture.samples[0] ?? new Float32Array(0)]);
    expect(result.silenceRatio).toBe(0);
    expect(result.clipping.count).toBe(0);
    expect(result.dcOffset.right).toBe(0);

    const left = new Float32Array([0.1, 0.1, 0.1]);
    const right = new Float32Array([-0.2, -0.2, -0.2]);
    const stereo = measureArtifacts([left, right]);
    expect(stereo.dcOffset.left).toBeCloseTo(0.1, 6);
    expect(stereo.dcOffset.right).toBeCloseTo(-0.2, 6);
    expect(stereo.dcOffset.maxAbs).toBeCloseTo(0.2, 6);
  });

  it("自定义削波阈值生效", () => {
    const signal = new Float32Array([0.05, 0.2, 0.05, 0.2]);
    const result = measureArtifacts([signal], 0.1);
    expect(result.clipping.count).toBe(2);
    expect(result.clipping.ratio).toBe(0.5);
    expect(result.clipping.longestRun).toBe(1);
  });
});
