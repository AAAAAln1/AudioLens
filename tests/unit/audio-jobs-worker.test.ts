/**
 * 音频任务 Worker 协议：消息路由、错误、进度、中止与回退。
 *
 * 通过 FakeWorker + mock 内联 Worker 模块，在 Node 中覆盖浏览器真实路径。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessResult } from "../../src/core/process/types";
import type { MeasureRequest } from "../../src/workers/measure.worker";
import type { ProcessWorkerRequest } from "../../src/workers/process.worker";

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

vi.mock("../../src/workers/measure.worker?worker&inline", () => ({ default: holder.FakeWorker }));
vi.mock("../../src/workers/process.worker?worker&inline", () => ({ default: holder.FakeWorker }));

import { measureAudio, processAudio, ProcessWorkerCache, type ProcessProgress } from "../../src/app/audio-jobs";
import { measure } from "../../src/core/measure/index";
import { createDefaultState } from "../../src/core/params/defaults";
import type { ParamState } from "../../src/core/params/types";

const SAMPLE_RATE = 48000;

/**
 * 生成短测试信号。
 *
 * @returns 双声道
 */
function signal(): Float32Array[] {
  const channel = new Float32Array(256);
  for (let index = 0; index < channel.length; index += 1) {
    channel[index] = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SAMPLE_RATE);
  }
  return [channel, channel.slice()];
}

/**
 * 关闭重型阶段的参数。
 *
 * @returns 参数
 */
function fastParams(): ParamState {
  return createDefaultState();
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

describe("measureAudio Worker 协议", () => {
  it("发送副本与 transfer，匹配 requestId 后返回测量结果并终止 Worker", async () => {
    const samples = signal();
    const promise = measureAudio(samples, SAMPLE_RATE);
    const worker = await waitForWorker();
    const request = worker.posted[0] as MeasureRequest;
    expect(request.type).toBe("measure");
    expect(request.sampleRate).toBe(SAMPLE_RATE);
    expect(request.samples[0]).not.toBe(samples[0]);
    expect(worker.transfers[0]).toHaveLength(2);
    const expected = measure(samples, SAMPLE_RATE);
    worker.emit({ type: "result", requestId: request.requestId, measurement: expected });
    await expect(promise).resolves.toBe(expected);
    expect(worker.terminated).toBe(true);
  });

  it("忽略不匹配的 requestId", async () => {
    const promise = measureAudio(signal(), SAMPLE_RATE);
    const worker = await waitForWorker();
    const request = worker.posted[0] as MeasureRequest;
    worker.emit({ type: "result", requestId: "other", measurement: measure(signal(), SAMPLE_RATE) });
    expect(worker.terminated).toBe(false);
    const expected = measure(signal(), SAMPLE_RATE);
    worker.emit({ type: "result", requestId: request.requestId, measurement: expected });
    await expect(promise).resolves.toBe(expected);
  });

  it("错误响应转为 AudioLensError", async () => {
    const promise = measureAudio(signal(), SAMPLE_RATE);
    const worker = await waitForWorker();
    const request = worker.posted[0] as MeasureRequest;
    worker.emit({ type: "error", requestId: request.requestId, code: "DECODE_FAILED", message: "坏文件" });
    await expect(promise).rejects.toMatchObject({ code: "DECODE_FAILED", message: "坏文件" });
    expect(worker.terminated).toBe(true);
  });

  it("Worker onerror 转为 WORKER_ERROR", async () => {
    const promise = measureAudio(signal(), SAMPLE_RATE);
    const worker = await waitForWorker();
    worker.fail();
    await expect(promise).rejects.toMatchObject({ code: "WORKER_ERROR" });
    expect(worker.terminated).toBe(true);
  });

  it("Worker 构造失败时回退主线程测量", async () => {
    holder.setThrow(true);
    const measurement = await measureAudio(signal(), SAMPLE_RATE);
    expect(measurement.sampleRate).toBe(SAMPLE_RATE);
    expect(holder.instances).toHaveLength(0);
  });
});

describe("processAudio 会话缓存", () => {
  let session: ProcessWorkerCache;

  beforeEach(() => {
    session = new ProcessWorkerCache();
  });

  afterEach(() => {
    session.dispose();
    vi.useRealTimers();
  });

  function run(controller = new AbortController()) {
    return processAudio(signal(), SAMPLE_RATE, fastParams(), { session, signal: controller.signal });
  }

  async function warm() {
    const pending = run();
    const worker = await waitForWorker();
    const { requestId } = worker.posted[0] as ProcessWorkerRequest;
    const result = { sampleRate: SAMPLE_RATE };
    worker.emit({ type: "result", requestId, result });
    await expect(pending).resolves.toBe(result);
    expect(worker.terminated).toBe(false);
    expect(worker.onmessage).toBeNull();
    return { worker, requestId };
  }

  it("复用同一线程，忽略旧响应，忙碌时不回收，再次空闲满 30 秒才终止", async () => {
    vi.useFakeTimers();
    const { worker, requestId } = await warm();
    vi.advanceTimersByTime(29999);
    expect(worker.terminated).toBe(false);
    const pending = run();
    await vi.advanceTimersByTimeAsync(30000);
    expect(holder.instances).toHaveLength(1);
    expect(worker.terminated).toBe(false);
    const next = worker.posted[1] as ProcessWorkerRequest;
    expect(next.requestId).not.toBe(requestId);
    worker.emit({ type: "result", requestId, result: {} });
    const result = { sampleRate: SAMPLE_RATE };
    worker.emit({ type: "result", requestId: next.requestId, result });
    await expect(pending).resolves.toBe(result);
    vi.advanceTimersByTime(29999);
    expect(worker.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(worker.terminated).toBe(true);
    expect(session.take()).toBeNull();
  });

  it("空闲线程异常后立即移出缓存", async () => {
    const { worker } = await warm();
    worker.fail();
    expect(worker.terminated).toBe(true);
    expect(session.take()).toBeNull();
  });

  it.each([
    ["error", "PROCESS_OUTPUT_INVALID"],
    ["onerror", "WORKER_ERROR"],
    ["aborted", "PROCESS_ABORTED"],
    ["abort", "PROCESS_ABORTED"],
  ])("复用后发生 %s 时终止线程，迟到结果不能重新入缓存", async (event, code) => {
    const { worker } = await warm();
    const controller = new AbortController();
    const pending = run(controller);
    await vi.waitFor(() => expect(worker.posted).toHaveLength(2));
    const { requestId } = worker.posted[1] as ProcessWorkerRequest;
    if (event === "abort") {
      controller.abort();
      expect(worker.posted[2]).toEqual({ type: "abort", requestId });
    } else if (event === "onerror") worker.fail();
    else worker.emit({ type: event, requestId, code, message: "处理失败" });
    await expect(pending).rejects.toMatchObject({ code });
    worker.emit({ type: "result", requestId, result: {} });
    expect(worker.terminated).toBe(true);
    expect(session.take()).toBeNull();
  });

  it("预先取消保留空闲线程，复制期间取消则终止已取出的线程且不发送请求", async () => {
    const { worker } = await warm();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(run(cancelled)).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(worker.terminated).toBe(false);
    const controller = new AbortController();
    const pending = run(controller);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(worker.posted).toHaveLength(1);
    expect(worker.terminated).toBe(true);
    expect(session.take()).toBeNull();
  });
});

describe("processAudio Worker 协议", () => {
  it("转发进度并返回处理结果，清理中止监听", async () => {
    const controller = new AbortController();
    const progress: ProcessProgress[] = [];
    const result = { stages: [], sampleRate: SAMPLE_RATE } as unknown as ProcessResult;
    const promise = processAudio(signal(), SAMPLE_RATE, fastParams(), {
      chain: "product",
      signal: controller.signal,
      onProgress: (info) => progress.push(info),
    });
    const worker = await waitForWorker();
    const request = worker.posted[0] as ProcessWorkerRequest;
    expect(request).toMatchObject({ type: "process", chain: "product" });
    worker.emit({
      type: "progress",
      requestId: request.requestId,
      stageName: "eq",
      completedStages: 1,
      totalStages: 19,
    });
    worker.emit({ type: "result", requestId: request.requestId, result });
    await expect(promise).resolves.toBe(result);
    expect(progress).toEqual([{ stageName: "eq", completedStages: 1, totalStages: 19 }]);
    expect(worker.terminated).toBe(true);
    controller.abort();
    expect(worker.posted).toHaveLength(1);
  });

  it("中止信号向 Worker 发送 abort 并转为 PROCESS_ABORTED", async () => {
    const controller = new AbortController();
    const promise = processAudio(signal(), SAMPLE_RATE, fastParams(), {
      chain: "competition",
      signal: controller.signal,
    });
    const worker = await waitForWorker();
    const request = worker.posted[0] as ProcessWorkerRequest;
    controller.abort();
    expect(worker.posted[1]).toEqual({ type: "abort", requestId: request.requestId });
    worker.emit({ type: "aborted", requestId: request.requestId });
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(worker.terminated).toBe(true);
  });

  it("错误响应转为对应错误码", async () => {
    const promise = processAudio(signal(), SAMPLE_RATE, fastParams(), { chain: "competition" });
    const worker = await waitForWorker();
    const request = worker.posted[0] as ProcessWorkerRequest;
    worker.emit({ type: "error", requestId: request.requestId, code: "PROCESS_OUTPUT_INVALID", message: "NaN" });
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_OUTPUT_INVALID" });
  });

  it("Worker onerror 转为 WORKER_ERROR", async () => {
    const promise = processAudio(signal(), SAMPLE_RATE, fastParams(), { chain: "competition" });
    const worker = await waitForWorker();
    worker.fail();
    await expect(promise).rejects.toMatchObject({ code: "WORKER_ERROR" });
  });

  it("结果已结算后忽略迟到消息与 onerror", async () => {
    const result = { stages: [] } as unknown as ProcessResult;
    const promise = processAudio(signal(), SAMPLE_RATE, fastParams(), { chain: "competition" });
    const worker = await waitForWorker();
    const request = worker.posted[0] as ProcessWorkerRequest;
    worker.emit({ type: "result", requestId: request.requestId, result });
    await expect(promise).resolves.toBe(result);
    worker.emit({ type: "error", requestId: request.requestId, code: "WORKER_ERROR", message: "迟到" });
    worker.fail();
    await Promise.resolve();
    await expect(promise).resolves.toBe(result);
  });

  it("Worker 构造失败时回退主线程产品链", async () => {
    holder.setThrow(true);
    const result = await processAudio(signal(), SAMPLE_RATE, fastParams(), { chain: "product" });
    expect(result.stages).toHaveLength(19);
    expect(holder.instances).toHaveLength(0);
  });
});
