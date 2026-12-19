/**
 * 可视化任务 Worker 协议：频谱图/频谱分析的消息路由、错误与回退。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpectrogramData } from "../../src/core/visual/spectrogram";
import type { SpectrogramRequest, SpectrumRequest } from "../../src/workers/visual.worker";

interface FakeWorkerInstance {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: (() => void) | null;
  posted: unknown[];
  transfers: Array<Transferable[] | undefined>;
  terminated: boolean;
  emit(data: unknown): void;
  fail(): void;
}

const holder = vi.hoisted(() => {
  const instances: FakeWorkerInstance[] = [];
  let throwOnConstruct = false;
  class FakeWorker implements FakeWorkerInstance {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    posted: unknown[] = [];
    transfers: Array<Transferable[] | undefined> = [];
    terminated = false;
    constructor() {
      if (throwOnConstruct) {
        throw new Error("worker 构造失败");
      }
      instances.push(this);
    }
    postMessage(message: unknown, transfer?: Transferable[]): void {
      this.posted.push(message);
      this.transfers.push(transfer);
    }
    terminate(): void {
      this.terminated = true;
    }
    emit(data: unknown): void {
      this.onmessage?.({ data } as MessageEvent);
    }
    fail(): void {
      this.onerror?.();
    }
  }
  return {
    instances,
    FakeWorker,
    setThrow(value: boolean): void {
      throwOnConstruct = value;
    },
  };
});

vi.mock("../../src/workers/visual.worker?worker&inline", () => ({ default: holder.FakeWorker }));

import { analyzeSpectrumAsync, computeSpectrogramAsync } from "../../src/app/visual-jobs";

const SAMPLE_RATE = 48000;

/**
 * 生成测试信号。
 *
 * @param length 采样点
 * @returns 双声道
 */
function signal(length = 8192): Float32Array[] {
  const channel = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    channel[index] = 0.2 * Math.sin((2 * Math.PI * 1000 * index) / SAMPLE_RATE);
  }
  return [channel, channel.slice()];
}

/**
 * 等待 Worker 实例创建。
 *
 * @returns FakeWorker
 */
async function waitForWorker(): Promise<FakeWorkerInstance> {
  await vi.waitFor(() => {
    expect(holder.instances.length).toBeGreaterThan(0);
  });
  const worker = holder.instances[0];
  if (!worker) {
    throw new Error("Worker 未创建");
  }
  return worker;
}

beforeEach(() => {
  holder.instances.length = 0;
  holder.setThrow(false);
  vi.stubGlobal("Worker", holder.FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("computeSpectrogramAsync Worker 协议", () => {
  it("发送副本与 transfer，匹配后返回频谱图数据并终止 Worker", async () => {
    const channels = signal();
    const promise = computeSpectrogramAsync(channels, SAMPLE_RATE, { fftSize: 2048, hopSize: 512 });
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrogramRequest;
    expect(request.type).toBe("spectrogram");
    expect(request.options.fftSize).toBe(2048);
    expect(request.samples[0]).not.toBe(channels[0]);
    expect(worker.transfers[0]).toHaveLength(2);
    const data = { frameCount: 1 } as unknown as SpectrogramData;
    worker.emit({ type: "spectrogram", requestId: request.requestId, data });
    await expect(promise).resolves.toBe(data);
    expect(worker.terminated).toBe(true);
  });

  it("忽略不匹配的 requestId", async () => {
    const promise = computeSpectrogramAsync(signal(), SAMPLE_RATE, {});
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrogramRequest;
    worker.emit({ type: "spectrogram", requestId: "other", data: {} as SpectrogramData });
    expect(worker.terminated).toBe(false);
    const data = { frameCount: 2 } as unknown as SpectrogramData;
    worker.emit({ type: "spectrogram", requestId: request.requestId, data });
    await expect(promise).resolves.toBe(data);
  });

  it("错误响应转为 AudioLensError", async () => {
    const promise = computeSpectrogramAsync(signal(), SAMPLE_RATE, {});
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrogramRequest;
    worker.emit({
      type: "error",
      requestId: request.requestId,
      code: "VISUALIZATION_RENDER_FAILED",
      message: "FFT 失败",
    });
    await expect(promise).rejects.toMatchObject({ code: "VISUALIZATION_RENDER_FAILED", message: "FFT 失败" });
  });

  it("意外响应类型转为 VISUALIZATION_RENDER_FAILED", async () => {
    const promise = computeSpectrogramAsync(signal(), SAMPLE_RATE, {});
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrogramRequest;
    worker.emit({ type: "spectrum", requestId: request.requestId, values: new Float32Array(1), fftSize: 2048 });
    await expect(promise).rejects.toMatchObject({ code: "VISUALIZATION_RENDER_FAILED", message: "频谱图响应类型错误" });
  });

  it("Worker onerror 转为 VISUALIZATION_RENDER_FAILED", async () => {
    const promise = computeSpectrogramAsync(signal(), SAMPLE_RATE, {});
    const worker = await waitForWorker();
    worker.fail();
    await expect(promise).rejects.toMatchObject({
      code: "VISUALIZATION_RENDER_FAILED",
      message: "频谱图 Worker 执行失败",
    });
    expect(worker.terminated).toBe(true);
  });

  it("Worker 构造失败时回退主线程计算", async () => {
    holder.setThrow(true);
    const data = await computeSpectrogramAsync(signal(), SAMPLE_RATE, { fftSize: 2048, hopSize: 1024 });
    expect(data.frameCount).toBeGreaterThan(0);
    expect(data.fftSize).toBe(2048);
    expect(holder.instances).toHaveLength(0);
  });
});

describe("analyzeSpectrumAsync Worker 协议", () => {
  it("发送请求并返回频谱数据", async () => {
    const promise = analyzeSpectrumAsync(signal(), SAMPLE_RATE, 4096, 4096);
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrumRequest;
    expect(request.type).toBe("spectrum");
    expect(request.centerSample).toBe(4096);
    expect(request.fftSize).toBe(4096);
    const values = new Float32Array([-20, -30]);
    worker.emit({ type: "spectrum", requestId: request.requestId, values, fftSize: 4096 });
    await expect(promise).resolves.toBe(values);
    expect(worker.terminated).toBe(true);
  });

  it("错误响应转为 AudioLensError", async () => {
    const promise = analyzeSpectrumAsync(signal(), SAMPLE_RATE, 0);
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrumRequest;
    worker.emit({ type: "error", requestId: request.requestId, code: "WORKER_ERROR", message: "崩溃" });
    await expect(promise).rejects.toMatchObject({ code: "WORKER_ERROR" });
  });

  it("意外响应类型转为 VISUALIZATION_RENDER_FAILED", async () => {
    const promise = analyzeSpectrumAsync(signal(), SAMPLE_RATE, 0);
    const worker = await waitForWorker();
    const request = worker.posted[0] as SpectrumRequest;
    worker.emit({ type: "spectrogram", requestId: request.requestId, data: {} as SpectrogramData });
    await expect(promise).rejects.toMatchObject({ code: "VISUALIZATION_RENDER_FAILED", message: "频谱响应类型错误" });
  });

  it("Worker onerror 转为 VISUALIZATION_RENDER_FAILED", async () => {
    const promise = analyzeSpectrumAsync(signal(), SAMPLE_RATE, 0);
    const worker = await waitForWorker();
    worker.fail();
    await expect(promise).rejects.toMatchObject({
      code: "VISUALIZATION_RENDER_FAILED",
      message: "频谱 Worker 执行失败",
    });
  });

  it("Worker 构造失败时回退主线程分析", async () => {
    holder.setThrow(true);
    const values = await analyzeSpectrumAsync(signal(), SAMPLE_RATE, 4096, 2048);
    expect(values.length).toBeGreaterThan(0);
    expect(holder.instances).toHaveLength(0);
  });
});
