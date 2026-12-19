/**
 * 流式处理 Worker 客户端：Worker 内重建来源、分块处理并导出，主线程只收进度与产物。
 */
import type { WavStreamingSource } from "../core/audio/streaming-source";
import { AudioLensError } from "../core/errors";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import type { ProcessWorkerRequest, ProcessWorkerResponse } from "../workers/process.worker";
import type { ProcessProgress } from "./audio-jobs";
import type { StreamProcessResult } from "./streaming-jobs";

let requestCounter = 0;

/**
 * 尝试创建处理 Worker。
 *
 * @returns Worker 或 null
 */
async function createStreamWorker(): Promise<Worker | null> {
  if (typeof Worker === "undefined") {
    return null;
  }
  try {
    const module = await import("../workers/process.worker?worker&inline");
    return new module.default();
  } catch {
    return null;
  }
}

/** 流式 Worker 选项。 */
export interface StreamWorkerOptions {
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 进度回调。 */
  readonly onProgress?: (info: ProcessProgress) => void;
  /** 块采样数。 */
  readonly chunkSamples?: number;
  /** 导出文件名。 */
  readonly fileName?: string | null;
  /** 复用处理前测量。 */
  readonly metricsBefore?: MeasurementResult;
  /** 仅处理前 N 个采样（预览用）。 */
  readonly limitSamples?: number;
}

/**
 * 在 Worker 中执行流式处理。
 *
 * @param source WAV 流式来源
 * @param sampleRate 采样率
 * @param params 参数
 * @param options 选项
 * @returns 流式产物；Worker 不可用时返回 null（调用方回退主线程）
 * @throws AudioLensError 处理失败或中止
 */
export async function processStreamingInWorker(
  source: WavStreamingSource,
  sampleRate: number,
  params: ParamState,
  options: StreamWorkerOptions = {},
): Promise<StreamProcessResult | null> {
  const worker = await createStreamWorker();
  if (options.signal?.aborted) {
    worker?.terminate();
    throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
  }
  if (!worker) {
    return null;
  }
  requestCounter += 1;
  const requestId = `stream-${Date.now()}-${requestCounter}`;
  return new Promise<StreamProcessResult>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      settled = true;
      options.signal?.removeEventListener("abort", abortListener);
      worker.terminate();
    };
    const abortListener = (): void => {
      const abortRequest: ProcessWorkerRequest = { type: "abort", requestId };
      try {
        worker.postMessage(abortRequest);
      } catch {
        // 消息通道关闭不应阻塞线程回收。
      }
      cleanup();
      reject(new AudioLensError("PROCESS_ABORTED", "处理已中止"));
    };
    options.signal?.addEventListener("abort", abortListener, { once: true });
    worker.onmessage = (event: MessageEvent<ProcessWorkerResponse>) => {
      const message = event.data;
      if (settled || message.requestId !== requestId) {
        return;
      }
      if (message.type === "progress") {
        options.onProgress?.({
          stageName: message.stageName,
          completedStages: message.completedStages,
          totalStages: message.totalStages,
          ...(message.chunkIndex !== undefined ? { chunkIndex: message.chunkIndex } : {}),
          ...(message.totalChunks !== undefined ? { totalChunks: message.totalChunks } : {}),
          ...(message.elapsedMs !== undefined ? { elapsedMs: message.elapsedMs } : {}),
        });
        return;
      }
      cleanup();
      if (message.type === "stream-result") {
        resolve(message.stream);
      } else if (message.type === "aborted") {
        reject(new AudioLensError("PROCESS_ABORTED", "处理已中止"));
      } else if (message.type === "error") {
        reject(new AudioLensError(message.code, message.message));
      } else {
        reject(new AudioLensError("WORKER_ERROR", "流式处理响应类型错误"));
      }
    };
    worker.onerror = () => {
      if (settled) {
        return;
      }
      cleanup();
      reject(new AudioLensError("WORKER_ERROR", "流式处理 Worker 执行失败"));
    };
    const request: ProcessWorkerRequest = {
      type: "stream",
      requestId,
      file: source.origin as Blob,
      header: source.header,
      name: source.meta.name,
      params,
      sampleRate,
      ...(options.chunkSamples !== undefined ? { chunkSamples: options.chunkSamples } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
      ...(options.limitSamples !== undefined ? { limitSamples: options.limitSamples } : {}),
    };
    try {
      worker.postMessage(request);
    } catch {
      cleanup();
      reject(new AudioLensError("WORKER_ERROR", "流式处理任务发送失败"));
    }
  });
}
