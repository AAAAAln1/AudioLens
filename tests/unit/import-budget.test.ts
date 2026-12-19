/**
 * 导入容量协商：预算来源、容量计算、判定矩阵与错误消息。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BYTES_PER_SAMPLE,
  CONSERVATIVE_HEAP_BYTES,
  assessCapacity,
  buildCapacityMessage,
  capacityError,
  capacitySamples,
  formatBytesLabel,
  formatDurationLabel,
  resolveMemoryBudget,
  streamingUnavailableError,
} from "../../src/core/audio/import-budget";

/**
 * 安装 performance.memory。
 *
 * @param memory 堆信息
 */
function stubHeap(memory: unknown): void {
  Object.defineProperty(performance, "memory", { value: memory, configurable: true });
}

afterEach(() => {
  Reflect.deleteProperty(performance, "memory");
  vi.unstubAllGlobals();
});

describe("常量", () => {
  it("每采样 4 字节，保守堆 512MB", () => {
    expect(BYTES_PER_SAMPLE).toBe(4);
    expect(CONSERVATIVE_HEAP_BYTES).toBe(512 * 1024 * 1024);
  });
});

describe("resolveMemoryBudget", () => {
  it("无 performance.memory 时使用保守预算", () => {
    const budget = resolveMemoryBudget();
    expect(budget.source).toBe("conservative");
    expect(budget.availableBytes).toBe(CONSERVATIVE_HEAP_BYTES);
    expect(budget.budgetBytes).toBe(Math.floor(CONSERVATIVE_HEAP_BYTES * 0.6));
    expect(budget.requiredCopies).toBe(4);
  });

  it("读取 jsHeapSizeLimit 与 usedJSHeapSize", () => {
    stubHeap({ jsHeapSizeLimit: 1000 * 1024 * 1024, usedJSHeapSize: 200 * 1024 * 1024 });
    const budget = resolveMemoryBudget();
    expect(budget.source).toBe("measured");
    expect(budget.availableBytes).toBe(800 * 1024 * 1024);
    expect(budget.budgetBytes).toBe(Math.floor(800 * 1024 * 1024 * 0.6));
  });

  it("堆信息非法时回退保守预算", () => {
    stubHeap({ jsHeapSizeLimit: 0, usedJSHeapSize: 10 });
    expect(resolveMemoryBudget().source).toBe("conservative");
    stubHeap(null);
    expect(resolveMemoryBudget().source).toBe("conservative");
  });

  it("显式覆盖优先，并夹紧比例与副本数", () => {
    const budget = resolveMemoryBudget({ availableBytes: 1024 * 1024, ratio: 2, requiredCopies: 0 });
    expect(budget.source).toBe("measured");
    expect(budget.availableBytes).toBe(1024 * 1024);
    expect(budget.ratio).toBe(1);
    expect(budget.requiredCopies).toBe(1);
    expect(budget.budgetBytes).toBe(1024 * 1024);
    const clamped = resolveMemoryBudget({ availableBytes: 1000, ratio: -1 });
    expect(clamped.ratio).toBe(0.05);
    expect(clamped.budgetBytes).toBe(50);
    const invalid = resolveMemoryBudget({ availableBytes: Number.NaN, ratio: Number.NaN });
    expect(Number.isFinite(invalid.budgetBytes)).toBe(true);
  });
});

describe("容量与格式化", () => {
  it("容量按声道与副本数缩放", () => {
    const budget = resolveMemoryBudget({ availableBytes: 1024 * 1024, ratio: 1, requiredCopies: 2 });
    expect(capacitySamples(2, budget)).toBe(Math.floor((1024 * 1024) / (4 * 2 * 2)));
    expect(capacitySamples(0, budget)).toBe(Math.floor((1024 * 1024) / (4 * 1 * 2)));
  });

  it("时长格式支持时/分/秒与非法值", () => {
    expect(formatDurationLabel(0)).toBe("0:00");
    expect(formatDurationLabel(65)).toBe("1:05");
    expect(formatDurationLabel(3600)).toBe("1:00:00");
    expect(formatDurationLabel(3725)).toBe("1:02:05");
    expect(formatDurationLabel(-1)).toBe("未知");
    expect(formatDurationLabel(Number.NaN)).toBe("未知");
  });

  it("字节格式保留 1 位 MB", () => {
    expect(formatBytesLabel(0)).toBe("0.0 MB");
    expect(formatBytesLabel(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytesLabel(-1)).toBe("未知");
  });

  it("容量建议包含时长、内存与动作", () => {
    const message = buildCapacityMessage(600, 300 * 1024 * 1024, 100 * 1024 * 1024, 240 * 1024 * 1024);
    expect(message).toContain("10:00");
    expect(message).toContain("240.0 MB");
    expect(message).toContain("Chrome/Edge");
    expect(buildCapacityMessage(0, 0, 0, 0)).toContain("无法预判");
    expect(buildCapacityMessage(60, 0, 0, 0)).toContain("文件 未知");
  });
});

describe("assessCapacity", () => {
  it("未知时长（压缩格式）不拒绝", () => {
    const verdict = assessCapacity({
      totalSamples: null,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 300 * 1024 * 1024,
      streamingAvailable: false,
    });
    expect(verdict.mode).toBe("memory");
    expect(verdict.requiredBytes).toBe(0);
    expect(verdict.durationSeconds).toBe(0);
    expect(verdict.fileBytes).toBe(300 * 1024 * 1024);
    const streaming = assessCapacity({
      totalSamples: null,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 1,
      streamingAvailable: true,
    });
    expect(streaming.mode).toBe("streaming");
  });

  it("容量内使用整段驻留", () => {
    const verdict = assessCapacity({
      totalSamples: 48000,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 1024,
      streamingAvailable: false,
      budget: { availableBytes: 64 * 1024 * 1024 },
    });
    expect(verdict.mode).toBe("memory");
    expect(verdict.requiredBytes).toBe(48000 * 2 * 4);
    expect(verdict.capacitySamples).toBeGreaterThan(48000);
  });

  it("超出容量且可流式时切流式", () => {
    const verdict = assessCapacity({
      totalSamples: 48000 * 60,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 10 * 1024 * 1024,
      streamingAvailable: true,
      budget: { availableBytes: 1024 * 1024 },
    });
    expect(verdict.mode).toBe("streaming");
    expect(verdict.message).toBeNull();
  });

  it("超出容量且不可流式时为 unavailable 并带建议", () => {
    const verdict = assessCapacity({
      totalSamples: 48000 * 60,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 10 * 1024 * 1024,
      streamingAvailable: false,
      budget: { availableBytes: 1024 * 1024 },
    });
    expect(verdict.mode).toBe("unavailable");
    expect(verdict.message).toContain("建议");
    const error = capacityError(verdict, "a.wav");
    expect(error.code).toBe("FILE_TOO_LARGE");
    expect(error.details?.durationSeconds).toBe(60);
    expect(error.details?.budgetBytes).toBeGreaterThan(0);
  });

  it("非法数值被夹紧", () => {
    const verdict = assessCapacity({
      totalSamples: Number.NaN,
      channels: 0,
      sampleRate: 0,
      fileBytes: -5,
      streamingAvailable: true,
    });
    expect(verdict.mode).toBe("streaming");
    expect(verdict.fileBytes).toBe(0);
    expect(verdict.capacitySamples).toBeGreaterThan(0);
  });

  it("流式不可用错误给出降级建议", () => {
    const error = streamingUnavailableError("缺少切片", "a.wav");
    expect(error.code).toBe("STREAMING_UNAVAILABLE");
    expect(error.message).toContain("Chrome/Edge");
    expect(error.details?.fileName).toBe("a.wav");
  });
});
