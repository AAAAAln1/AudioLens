/**
 * 可视化任务：Worker 不可用时的主线程回退、错误收敛与请求类型。
 */
import { describe, expect, it } from "vitest";
import {
  analyzeSpectrumAsync,
  computePeaks,
  computeSpectrogramAsync,
  isVisualRequest,
  normalizeVisualError,
} from "../../src/app/visual-jobs";
import { AudioLensError } from "../../src/core/errors";

/**
 * 生成正弦信号。
 *
 * @param seconds 时长
 * @returns 声道
 */
function signal(seconds = 0.2): Float32Array[] {
  const length = Math.round(48000 * seconds);
  const channel = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    channel[index] = 0.3 * Math.sin((2 * Math.PI * 440 * index) / 48000);
  }
  return [channel, channel.slice()];
}

describe("可视化任务回退", () => {
  it("computePeaks 返回多级峰值金字塔", async () => {
    const pyramid = await computePeaks(signal(), 48000);
    expect(pyramid.sampleRate).toBe(48000);
    expect(pyramid.channelCount).toBe(2);
    expect(pyramid.levels.length).toBeGreaterThan(0);
    expect(pyramid.maxAbs).toBeGreaterThan(0.2);
  });

  it("computeSpectrogramAsync 无 Worker 时主线程计算", async () => {
    const data = await computeSpectrogramAsync(signal(), 48000, {
      fftSize: 1024,
      hopSize: 256,
      minDb: -100,
      maxDb: 0,
    });
    expect(data.frameCount).toBeGreaterThan(0);
    expect(data.binCount).toBe(513);
    expect(data.fftSize).toBe(1024);
    expect(Array.from(data.frames.slice(0, 8)).every((value) => Number.isFinite(value))).toBe(true);
  });

  it("空声道时频谱图与频谱分析都抛类型化错误", async () => {
    await expect(
      computeSpectrogramAsync([], 48000, { fftSize: 1024, hopSize: 256, minDb: -100, maxDb: 0 }),
    ).rejects.toMatchObject({ code: "VISUALIZATION_RENDER_FAILED" });
    await expect(analyzeSpectrumAsync([], 48000, 0, 1024)).rejects.toMatchObject({
      code: "VISUALIZATION_RENDER_FAILED",
    });
  });

  it("analyzeSpectrumAsync 返回频点 dBFS", async () => {
    // analyzeSpectrum 仅支持 2048/4096，其余长度按 2048 处理。
    const values = await analyzeSpectrumAsync(signal(), 48000, 2400, 1024);
    expect(values).toHaveLength(1025);
    expect(Array.from(values).every((value) => Number.isFinite(value))).toBe(true);
  });

  it("错误收敛保留类型化错误码，其余回退为渲染失败", () => {
    expect(normalizeVisualError(new AudioLensError("PROCESS_ABORTED", "中止")).code).toBe("PROCESS_ABORTED");
    expect(normalizeVisualError(new Error("FFT 崩溃")).code).toBe("VISUALIZATION_RENDER_FAILED");
    expect(normalizeVisualError("字符串错误").code).toBe("VISUALIZATION_RENDER_FAILED");
  });

  it("isVisualRequest 只接受频谱图与频谱请求", () => {
    expect(
      isVisualRequest({
        type: "spectrogram",
        requestId: "s",
        samples: [],
        sampleRate: 48000,
        options: { fftSize: 1024, hopSize: 256, minDb: -100, maxDb: 0 },
      }),
    ).toBe(true);
    expect(
      isVisualRequest({
        type: "spectrum",
        requestId: "s",
        samples: [],
        sampleRate: 48000,
        centerSample: 0,
        fftSize: 1024,
      }),
    ).toBe(true);
  });
});
