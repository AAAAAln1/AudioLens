/**
 * 流式处理 Worker 客户端：请求协议、进度、产物、中止与回退。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWavStreamingSource, type WavStreamingSource } from "../../src/core/audio/streaming-source";
import { probeWavHeader } from "../../src/core/audio/wav";
import { encodeWav } from "../../src/core/audio/wav-encode";
import type { ProcessResult } from "../../src/core/process/types";
import type { PeakPyramid } from "../../src/core/visual/peaks";
import { createDefaultState } from "../../src/core/params/defaults";
import type { ProcessWorkerRequest } from "../../src/workers/process.worker";

interface FakeWorkerInstance {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: (() => void) | null;
  posted: unknown[];
  terminated: boolean;
  emit(data: unknown): void;
}

const holder = vi.hoisted(() => {
  const instances: FakeWorkerInstance[] = [];
  class FakeWorker implements FakeWorkerInstance {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    posted: unknown[] = [];
    terminated = false;
    constructor() {
      instances.push(this);
    }
    postMessage(message: unknown): void {
      this.posted.push(message);
    }
    terminate(): void {
      this.terminated = true;
    }
    emit(data: unknown): void {
      this.onmessage?.({ data } as MessageEvent);
    }
  }
  return { instances, FakeWorker };
});

vi.mock("../../src/workers/process.worker?worker&inline", () => ({ default: holder.FakeWorker }));

import { processStreamingInWorker } from "../../src/app/streaming-worker";

const SR = 48000;

/**
 * 构造真实 WAV 流式来源。
 *
 * @returns 来源
 */
function source(): WavStreamingSource {
  const left = new Float32Array(2400);
  const right = new Float32Array(2400);
  for (let index = 0; index < left.length; index += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SR);
    left[index] = value;
    right[index] = -value;
  }
  const bytes = encodeWav([left, right], { sampleRate: SR, bitDepth: 16 });
  const probe = probeWavHeader(bytes, { complete: true });
  if (!probe.header) {
    throw new Error("WAV 头解析失败");
  }
  return createWavStreamingSource(new Blob([bytes as unknown as BlobPart]), probe.header, "clip.wav", {
    blockSamples: 600,
  });
}

/**
 * 等待 Worker 实例并返回首个请求。
 *
 * @returns Worker 与请求
 */
async function waitForRequest(): Promise<{ worker: FakeWorkerInstance; request: ProcessWorkerRequest }> {
  await vi.waitFor(() => {
    expect(holder.instances.length).toBeGreaterThan(0);
  });
  const worker = holder.instances[0];
  if (!worker) {
    throw new Error("Worker 未创建");
  }
  await vi.waitFor(() => {
    expect(worker.posted.length).toBeGreaterThan(0);
  });
  return { worker, request: worker.posted[0] as ProcessWorkerRequest };
}

/**
 * 构造假的流式产物。
 *
 * @returns 产物
 */
function fakeStream(): {
  result: ProcessResult;
  blob: Blob;
  peaks: PeakPyramid;
  bitDepth: 16 | 24 | 32;
  fileName: string;
} {
  return {
    result: { samples: [] } as unknown as ProcessResult,
    blob: new Blob(["wav"], { type: "audio/wav" }),
    peaks: { sampleRate: SR, length: 2400, channelCount: 2, maxAbs: 0.2, levels: [] },
    bitDepth: 24,
    fileName: "out.wav",
  };
}

beforeEach(() => {
  holder.instances.length = 0;
  vi.stubGlobal("Worker", holder.FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("processStreamingInWorker", () => {
  it("发送 stream 请求，转发进度并在 stream-result 后返回产物", async () => {
    const progress: number[] = [];
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), {
      chunkSamples: 600,
      fileName: "out.wav",
      onProgress: (info) => progress.push(info.completedStages),
    });
    const { worker, request } = await waitForRequest();
    expect(request.type).toBe("stream");
    expect(request.type === "stream" ? request.name : "").toBe("clip.wav");
    expect(request.type === "stream" ? request.chunkSamples : 0).toBe(600);
    expect(request.type === "stream" ? request.file.size : 0).toBeGreaterThan(44);
    worker.emit({
      type: "progress",
      requestId: request.requestId,
      stageName: "降噪",
      completedStages: 3,
      totalStages: 19,
    });
    expect(progress).toEqual([3]);
    const stream = fakeStream();
    worker.emit({ type: "stream-result", requestId: request.requestId, stream });
    await expect(promise).resolves.toBe(stream);
    expect(worker.terminated).toBe(true);
  });

  it("aborted 响应映射为 PROCESS_ABORTED", async () => {
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), { chunkSamples: 600 });
    const { worker, request } = await waitForRequest();
    worker.emit({ type: "aborted", requestId: request.requestId });
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
  });

  it("error 响应映射为类型化错误", async () => {
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), { chunkSamples: 600 });
    const { worker, request } = await waitForRequest();
    worker.emit({ type: "error", requestId: request.requestId, code: "PROCESS_OUTPUT_INVALID", message: "长度异常" });
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_OUTPUT_INVALID", message: "长度异常" });
  });

  it("忽略其他 requestId 的响应，非流式响应映射为 WORKER_ERROR", async () => {
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), { chunkSamples: 600 });
    const { worker, request } = await waitForRequest();
    worker.emit({ type: "stream-result", requestId: "other", stream: fakeStream() });
    worker.emit({ type: "result", requestId: request.requestId, result: { samples: [] } });
    await expect(promise).rejects.toMatchObject({ code: "WORKER_ERROR" });
    expect(worker.terminated).toBe(true);
  });

  it("Worker 执行失败映射为 WORKER_ERROR", async () => {
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), { chunkSamples: 600 });
    const { worker } = await waitForRequest();
    worker.onerror?.();
    await expect(promise).rejects.toMatchObject({ code: "WORKER_ERROR" });
    expect(worker.terminated).toBe(true);
  });

  it("中止信号向 Worker 发送 abort 请求并按 aborted 结束", async () => {
    const controller = new AbortController();
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), {
      chunkSamples: 600,
      signal: controller.signal,
    });
    const { worker, request } = await waitForRequest();
    controller.abort();
    expect(worker.posted).toContainEqual({ type: "abort", requestId: request.requestId });
    expect(worker.terminated).toBe(true);
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    worker.emit({ type: "stream-result", requestId: request.requestId, stream: fakeStream() });
  });

  it("创建线程期间取消时不再发送音频", async () => {
    const controller = new AbortController();
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(holder.instances[0]).toMatchObject({ posted: [], terminated: true });
  });

  it("中止消息无法发送时仍立即回收且丢弃迟到进度", async () => {
    const controller = new AbortController();
    const onProgress = vi.fn();
    const promise = processStreamingInWorker(source(), SR, createDefaultState(), {
      signal: controller.signal,
      onProgress,
    });
    const { worker, request } = await waitForRequest();
    Object.freeze(worker.posted);
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(worker.terminated).toBe(true);
    worker.emit({ type: "progress", requestId: request.requestId, completedStages: 2 });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("Worker 不可用时返回 null", async () => {
    vi.stubGlobal("Worker", undefined);
    await expect(processStreamingInWorker(source(), SR, createDefaultState(), {})).resolves.toBeNull();
  });
});
