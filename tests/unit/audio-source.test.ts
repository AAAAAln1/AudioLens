/**
 * AudioSource 抽象：内存来源读取语义、输入判别与元信息。
 */
import { describe, expect, it } from "vitest";
import {
  MemoryAudioSource,
  describeAudioInput,
  isAudioSource,
  readAudioInput,
  type AudioSource,
} from "../../src/core/audio/AudioSource";

/**
 * 构造测试声道。
 *
 * @returns 声道
 */
function samples(): Float32Array[] {
  return [new Float32Array([0.1, 0.2, 0.3, 0.4]), new Float32Array([-0.1, -0.2, -0.3, -0.4])];
}

describe("MemoryAudioSource", () => {
  it("读取区间并裁剪边界，返回副本", async () => {
    const source = new MemoryAudioSource(samples(), 48000, "unit");
    expect(source.meta).toEqual({ sampleRate: 48000, channels: 2, totalSamples: 4, name: "unit" });
    const chunk = await source.read(1, 2);
    expect(Array.from(chunk[0] ?? []).map((value) => Number(value.toFixed(5)))).toEqual([0.2, 0.3]);
    expect(Array.from(chunk[1] ?? []).map((value) => Number(value.toFixed(5)))).toEqual([-0.2, -0.3]);
    chunk[0]![0] = 9;
    expect(source.peek()?.[0]?.[1]).toBeCloseTo(0.2, 6);
    const clamped = await source.read(3, 10);
    expect(clamped[0]?.length).toBe(1);
    const negative = await source.read(-5, 2);
    expect(Array.from(negative[0] ?? []).map((value) => Number(value.toFixed(5)))).toEqual([0.1, 0.2]);
  });

  it("dispose 后 read 返回空数组且 peek 为 null", async () => {
    const source = new MemoryAudioSource(samples(), 48000, "unit");
    source.dispose();
    expect(source.peek()).toBeNull();
    expect(await source.read(0, 2)).toEqual([]);
  });
});

describe("isAudioSource / readAudioInput / describeAudioInput", () => {
  it("识别 AudioSource 与声道数组", () => {
    const source = new MemoryAudioSource(samples(), 48000, "unit");
    expect(isAudioSource(source)).toBe(true);
    expect(isAudioSource(samples())).toBe(false);
    expect(isAudioSource(null)).toBe(false);
    expect(isAudioSource({})).toBe(false);
    expect(isAudioSource({ read: () => undefined, meta: null })).toBe(false);
    const fake: AudioSource = {
      meta: { sampleRate: 1, channels: 1, totalSamples: 0, name: "x" },
      read: async () => [],
      dispose: () => undefined,
    };
    expect(isAudioSource(fake)).toBe(true);
  });

  it("按输入类型读取区间", async () => {
    const array = samples();
    const fromArray = await readAudioInput(array, 1, 2);
    expect(Array.from(fromArray[0] ?? []).map((value) => Number(value.toFixed(5)))).toEqual([0.2, 0.3]);
    const source = new MemoryAudioSource(samples(), 48000, "unit");
    const fromSource = await readAudioInput(source, 2, 2);
    expect(Array.from(fromSource[1] ?? []).map((value) => Number(value.toFixed(5)))).toEqual([-0.3, -0.4]);
  });

  it("生成元信息", () => {
    const array = samples();
    expect(describeAudioInput(array, 48000, "arr")).toEqual({
      sampleRate: 48000,
      channels: 2,
      totalSamples: 4,
      name: "arr",
    });
    const source = new MemoryAudioSource(samples(), 44100, "src");
    expect(describeAudioInput(source, 48000, "ignored").sampleRate).toBe(44100);
  });
});
