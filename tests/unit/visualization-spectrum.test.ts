/**
 * 频谱数据：STFT 频谱图与播放头分析器的代际、错误与调度。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpectrumData, type SpectrumInput } from "../../src/app/visualization-spectrum";
import { analyzeSpectrumAsync, computeSpectrogramAsync } from "../../src/app/visual-jobs";
import type { SpectrogramData } from "../../src/core/visual/spectrogram";
import { createVisualizationState } from "../../src/core/visual/types";

vi.mock("../../src/app/visual-jobs", () => ({
  computeSpectrogramAsync: vi.fn(),
  analyzeSpectrumAsync: vi.fn(),
  normalizeVisualError: (error: unknown): { message: string } => ({
    message: error instanceof Error ? error.message : "视觉计算失败",
  }),
}));

const computeMock = vi.mocked(computeSpectrogramAsync);
const analyzeMock = vi.mocked(analyzeSpectrumAsync);

/**
 * 构造频谱图数据。
 *
 * @param seed 标识
 * @returns 频谱图
 */
function spectrogram(seed: number): SpectrogramData {
  return {
    frames: new Float32Array([seed]),
    frameCount: 1,
    binCount: 1,
    fftSize: 2,
    hopSize: 1,
    startSample: 0,
    endSample: 100,
    sampleRate: 48000,
    minDb: -100,
    maxDb: 0,
  };
}

/**
 * 构造频谱依赖。
 *
 * @param overrides 覆盖字段
 * @returns 依赖与错误记录
 */
function harness(overrides: Partial<SpectrumInput> = {}): {
  input: SpectrumInput;
  errors: (string | null)[];
} {
  const errors: (string | null)[] = [];
  const input: SpectrumInput = {
    getOriginalChannels: () => [new Float32Array(8)],
    getProcessedChannels: () => [new Float32Array(8)],
    getSampleRate: () => 48000,
    getSettings: () => createVisualizationState(0).spectrogram,
    getPlayheadSample: () => 4,
    hasProcessed: () => true,
    isEnabled: () => true,
    setError: (message) => errors.push(message),
    ...overrides,
  };
  return { input, errors };
}

beforeEach(() => {
  computeMock.mockReset();
  analyzeMock.mockReset();
  computeMock.mockResolvedValue(spectrogram(1));
  analyzeMock.mockResolvedValue(new Float32Array([1, 2]));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("频谱数据", () => {
  it("无音频时清空且不计算", async () => {
    const test = harness({ getOriginalChannels: () => [] });
    const data = createSpectrumData(test.input);
    await data.reload();
    expect(data.original.value).toBeNull();
    expect(data.processed.value).toBeNull();
    expect(computeMock).not.toHaveBeenCalled();
  });

  it("无处理结果时只计算原始频谱", async () => {
    const test = harness({ hasProcessed: () => false });
    const data = createSpectrumData(test.input);
    await data.reload();
    expect(data.original.value?.frames[0]).toBe(1);
    expect(data.processed.value).toBeNull();
    expect(test.errors).toContain(null);
  });

  it("流式模式处理后声道为空时跳过处理后频谱且不报错", async () => {
    const test = harness({ getProcessedChannels: () => [] });
    const data = createSpectrumData(test.input);
    await data.reload();
    expect(data.original.value?.frames[0]).toBe(1);
    expect(data.processed.value).toBeNull();
    expect(computeMock).toHaveBeenCalledTimes(1);
    expect(test.errors).toEqual([null]);
  });

  it("有处理结果时同时计算原始与处理后频谱", async () => {
    computeMock.mockResolvedValueOnce(spectrogram(1)).mockResolvedValueOnce(spectrogram(2));
    const test = harness();
    const data = createSpectrumData(test.input);
    await data.reload();
    expect(data.original.value?.frames[0]).toBe(1);
    expect(data.processed.value?.frames[0]).toBe(2);
  });

  it("计算失败时写入错误信息", async () => {
    computeMock.mockRejectedValueOnce(new Error("FFT 失败"));
    const test = harness();
    const data = createSpectrumData(test.input);
    await data.reload();
    expect(test.errors).toContain("FFT 失败");
    expect(data.original.value).toBeNull();
  });

  it("旧代际结果被丢弃", async () => {
    let resolveFirst: ((value: SpectrogramData) => void) | null = null;
    computeMock
      .mockImplementationOnce(
        () =>
          new Promise<SpectrogramData>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(spectrogram(2));
    const test = harness();
    const data = createSpectrumData(test.input);
    const first = data.reload();
    const second = data.reload();
    await second;
    expect(data.original.value?.frames[0]).toBe(2);
    resolveFirst?.(spectrogram(1));
    await first;
    expect(data.original.value?.frames[0]).toBe(2);
  });

  it("分析器关闭或无音频时不计算", async () => {
    vi.useFakeTimers();
    const disabled = harness({ isEnabled: () => false });
    const disabledData = createSpectrumData(disabled.input);
    disabledData.scheduleAnalyzer();
    const empty = harness({ getOriginalChannels: () => [] });
    const emptyData = createSpectrumData(empty.input);
    emptyData.scheduleAnalyzer();
    await vi.advanceTimersByTimeAsync(200);
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it("分析器节流 200ms 并支持处理后频谱", async () => {
    vi.useFakeTimers();
    const test = harness();
    const data = createSpectrumData(test.input);
    data.scheduleAnalyzer();
    data.scheduleAnalyzer();
    expect(analyzeMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(analyzeMock).toHaveBeenCalledTimes(2);
    expect(data.analyzerOriginal.value).toEqual([1, 2]);
    expect(data.analyzerProcessed.value).toEqual([1, 2]);
  });

  it("分析器失败写入错误，dispose 取消未触发的调度", async () => {
    vi.useFakeTimers();
    analyzeMock.mockRejectedValueOnce(new Error("分析失败"));
    const test = harness({ hasProcessed: () => false });
    const data = createSpectrumData(test.input);
    data.scheduleAnalyzer();
    await vi.advanceTimersByTimeAsync(200);
    expect(test.errors).toContain("分析失败");
    expect(data.analyzerProcessed.value).toBeNull();
    data.scheduleAnalyzer();
    data.dispose();
    await vi.advanceTimersByTimeAsync(200);
    expect(analyzeMock).toHaveBeenCalledTimes(1);
  });

  it("clear 清空频谱图", async () => {
    const test = harness();
    const data = createSpectrumData(test.input);
    await data.reload();
    expect(data.original.value).not.toBeNull();
    data.clear();
    expect(data.original.value).toBeNull();
    expect(data.processed.value).toBeNull();
  });
});
it("持续输入 200ms 仍采当前帧，暂停不丢末帧", async () => {
  vi.useFakeTimers();
  let head = 0;
  const data = createSpectrumData(harness({ getPlayheadSample: () => head }).input);
  for (let n = 0; n < 12; n++) {
    head = n * 320;
    data.scheduleAnalyzer();
    await vi.advanceTimersByTimeAsync(18);
  }
  expect(analyzeMock.mock.calls[0]?.[2]).toEqual(3520);
  head = 4160;
  data.scheduleAnalyzer(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(analyzeMock.mock.calls.at(-1)?.[2]).toBe(4160);
  data.dispose();
});
