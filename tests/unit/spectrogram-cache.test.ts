/**
 * 频谱图缓存：键生成与 LRU 淘汰顺序。
 */
import { describe, expect, it } from "vitest";
import { SpectrogramCache, spectrogramKey } from "../../src/core/visual/spectrogram-cache";
import type { SpectrogramData } from "../../src/core/visual/spectrogram";

/**
 * 构造占位数据。
 *
 * @returns 数据
 */
function data(): SpectrogramData {
  return { frames: [], fftSize: 2048, hopSize: 512, sampleRate: 48000 } as unknown as SpectrogramData;
}

describe("spectrogramKey", () => {
  it("包含轨道、FFT、hop、区间与色阶并取整", () => {
    const key = spectrogramKey({
      track: "original",
      fftSize: 2048,
      hopSize: 512,
      startSample: 1.4,
      endSample: 9.6,
      minDb: -90,
      maxDb: 0,
    });
    expect(key).toBe("original:2048:512:1:10:-90:0");
  });
});

describe("SpectrogramCache", () => {
  it("读取命中会刷新最近使用", () => {
    const cache = new SpectrogramCache(2);
    const first = data();
    const second = data();
    cache.set("a", first);
    cache.set("b", second);
    expect(cache.get("a")).toBe(first);
    cache.set("c", data());
    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")).toBe(first);
    expect(cache.get("c")).not.toBeNull();
  });

  it("重复写入不增加条目，上限至少为 1", () => {
    const cache = new SpectrogramCache(0);
    cache.set("a", data());
    cache.set("a", data());
    expect(cache.size).toBe(1);
    cache.set("b", data());
    expect(cache.size).toBe(1);
    expect(cache.get("a")).toBeNull();
  });

  it("clear 清空", () => {
    const cache = new SpectrogramCache(4);
    cache.set("a", data());
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get("a")).toBeNull();
  });
});
