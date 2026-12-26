/**
 * 测量与处理任务执行器。
 *
 * 浏览器环境优先使用 Worker（内联打包，兼容单文件构建）；Worker 不可用时
 * 退化为当前线程执行，保证测试环境与受限环境仍可完成用例。
 */
import { AudioLensError, toAudioLensError } from "../core/errors";
import type { AudioSource } from "../core/audio/AudioSource";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import type { ProcessChain } from "../core/process/chain-profile";
import type { ProcessResult } from "../core/process/types";
import type { MeasureRequest, MeasureResponse } from "../workers/measure.worker";
import type { ProcessWorkerRequest, ProcessWorkerResponse } from "../workers/process.worker";
import { yieldToMain } from "./yield-main";

/** 测量函数类型。 */
export type MeasureFn = (samples: readonly Float32Array[], sampleRate: number) => Promise<MeasurementResult>;

/** 处理函数选项。 */
export interface ProcessOptions {
  /** 仅同一会话的连续调参复用空闲 Worker。 */
  readonly session?: ProcessWorkerCache;
  /** 试听模式不得复用正式生成的中间结果。 */
  readonly preview?: boolean;
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 进度回调。 */
  readonly onProgress?: (info: ProcessProgress) => void;
  /** 处理链类型；默认竞赛链。 */
  readonly chain?: ProcessChain;
  /** 复用已完成的处理前测量。 */
  readonly metricsBefore?: MeasurementResult;
}

/** 处理函数类型。 */
export type ProcessFn = (
  samples: readonly Float32Array[],
  sampleRate: number,
  params: ParamState,
  options?: ProcessOptions,
) => Promise<ProcessResult>;

/** 处理进度。 */
export interface ProcessProgress {
  /** 阶段名。 */
  readonly stageName: string;
  /** 已完成阶段数。 */
  readonly completedStages: number;
  /** 总阶段数。 */
  readonly totalStages: number;
  /** 当前块索引。 */
  readonly chunkIndex?: number;
  /** 总块数。 */
  readonly totalChunks?: number;
  /** 已用毫秒。 */
  readonly elapsedMs?: number;
}

let requestCounter = 0;

/**
 * 生成请求 ID。
 *
 * @param prefix 前缀
 * @returns 请求 ID
 */
function nextRequestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${Date.now()}-${requestCounter}`;
}

/**
 * 复制声道并返回可转移的缓冲区。
 *
 * 按块复制并在块间让出主线程：长音频（数千万采样）一次 `slice` 会产生
 * 上百毫秒的长任务，分片后每个任务只有数毫秒。
 *
 * @param samples 声道
 * @returns 副本与缓冲区列表
 */
async function copyForTransfer(
  samples: readonly Float32Array[],
  signal?: AbortSignal,
): Promise<{ copies: Float32Array[]; buffers: Transferable[] }> {
  const chunk = 512 * 1024;
  const length = samples[0]?.length ?? 0;
  const copies = samples.map((channel) => new Float32Array(channel.length));
  let started = performance.now();
  for (let offset = 0; offset < length; offset += chunk) {
    if (signal?.aborted) throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    const end = Math.min(length, offset + chunk);
    for (let index = 0; index < samples.length; index += 1) {
      const source = samples[index];
      const target = copies[index];
      if (source && target) {
        target.set(source.subarray(offset, end), offset);
      }
    }
    if (end < length && performance.now() - started >= 8) {
      await yieldToMain();
      started = performance.now();
    }
  }
  return { copies, buffers: copies.map((channel) => channel.buffer as Transferable) };
}

/**
 * 尝试创建测量 Worker。
 *
 * @returns Worker 或 null
 */
async function createMeasureWorker(): Promise<Worker | null> {
  if (typeof Worker === "undefined") {
    return null;
  }
  try {
    const module = await import("../workers/measure.worker?worker&inline");
    return new module.default();
  } catch {
    return null;
  }
}

/**
 * 尝试创建处理 Worker。
 *
 * @returns Worker 或 null
 */
async function createProcessWorker(): Promise<Worker | null> {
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

/** 每个会话最多保留一个空闲线程。忙碌中的请求彼此独立，不共享消息处理器。 */
export class ProcessWorkerCache {
  private idle: Worker | null = null;
  private timer?: ReturnType<typeof setTimeout>;

  take(): Worker | null {
    const worker = this.idle;
    clearTimeout(this.timer);
    this.idle = null;
    if (worker) worker.onerror = null;
    return worker;
  }

  release(worker: Worker): void {
    this.dispose();
    this.idle = worker;
    worker.onmessage = null;
    worker.onerror = () => this.dispose();
    this.timer = setTimeout(() => this.dispose(), 30000);
  }

  dispose(): void {
    this.take()?.terminate();
  }
}

/**
 * 测量音频来源：流式读取分块并在单遍内累加，不驻留整段音频。
 *
 * @param source 音频来源
 * @param chunkSamples 块大小
 * @param onProgress 进度回调
 * @returns 测量结果
 * @throws AudioLensError 读取或测量失败
 */
export async function measureSource(
  source: AudioSource,
  chunkSamples?: number,
  onProgress?: (processed: number, total: number) => void,
  onChunk?: (channels: Float32Array[]) => void,
): Promise<MeasurementResult> {
  try {
    const { measureAudioSource } = await import("../core/measure/streaming");
    return await measureAudioSource(source, chunkSamples, onProgress, onChunk);
  } catch (error) {
    throw toAudioLensError(error, "DECODE_FAILED");
  }
}

/**
 * 在 Worker 中执行测量；Worker 不可用时当前线程执行。
 *
 * @param samples 声道
 * @param sampleRate 采样率
 * @returns 测量结果
 * @throws AudioLensError Worker 或测量失败
 */
export async function measureAudio(samples: readonly Float32Array[], sampleRate: number): Promise<MeasurementResult> {
  const worker = await createMeasureWorker();
  if (!worker) {
    const { measure } = await import("../core/measure/index");
    return measure(samples, sampleRate);
  }
  const requestId = nextRequestId("measure");
  const { copies, buffers } = await copyForTransfer(samples).catch((error: unknown) => {
    worker.terminate();
    throw toAudioLensError(error, "WORKER_ERROR");
  });
  return new Promise<MeasurementResult>((resolve, reject) => {
    const cleanup = (): void => {
      worker.terminate();
    };
    worker.onmessage = (event: MessageEvent<MeasureResponse>) => {
      const message = event.data;
      if (message.requestId !== requestId) {
        return;
      }
      cleanup();
      if (message.type === "result") {
        resolve(message.measurement);
      } else {
        reject(new AudioLensError(message.code, message.message));
      }
    };
    worker.onerror = () => {
      cleanup();
      reject(new AudioLensError("WORKER_ERROR", "测量 Worker 执行失败"));
    };
    const request: MeasureRequest = { type: "measure", requestId, samples: copies, sampleRate };
    try {
      worker.postMessage(request, buffers);
    } catch (error) {
      cleanup();
      reject(toAudioLensError(error, "WORKER_ERROR"));
    }
  });
}

/**
 * 在 Worker 中执行处理；Worker 不可用时当前线程执行。
 *
 * @param samples 声道
 * @param sampleRate 采样率
 * @param params 参数状态
 * @param options 中止信号与进度回调
 * @returns 处理结果
 * @throws AudioLensError 处理失败或中止
 */
export async function processAudio(
  samples: readonly Float32Array[],
  sampleRate: number,
  params: ParamState,
  options: ProcessOptions = {},
): Promise<ProcessResult> {
  const chain = options.chain ?? "competition";
  if (options.signal?.aborted) throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
  const worker = options.session?.take() ?? (await createProcessWorker());
  if (!worker) {
    // 正常使用 Worker 时，主线程不再重复下载整条音频处理链。
    if (chain === "product") {
      const [{ processProduct }, { buildProductChainOptions }] = await Promise.all([
        import("../core/process/product-chain"),
        import("../core/process/product-options"),
      ]);
      return processProduct(
        samples,
        sampleRate,
        params,
        buildProductChainOptions(params, samples, sampleRate, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onProgress ? { onStage: options.onProgress } : {}),
          ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
        }),
      );
    }
    const { process } = await import("../core/process/chain");
    return process(samples, sampleRate, params, options.signal, options.onProgress, {
      ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
    });
  }
  const requestId = nextRequestId("process");
  let transfer: Awaited<ReturnType<typeof copyForTransfer>>;
  try {
    transfer = await copyForTransfer(samples, options.signal);
    if (options.signal?.aborted) throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
  } catch (error) {
    worker.terminate();
    throw error;
  }
  const { copies, buffers } = transfer;
  return new Promise<ProcessResult>((resolve, reject) => {
    let settled = false;
    const cleanup = (reuse = false): void => {
      settled = true;
      options.signal?.removeEventListener("abort", abortListener);
      if (reuse && options.session) options.session.release(worker);
      else worker.terminate();
    };
    const abortListener = (): void => {
      const abortRequest: ProcessWorkerRequest = { type: "abort", requestId };
      try {
        worker.postMessage(abortRequest);
      } catch {
        // 即使消息通道已关闭，本地取消也必须完成。
      }
      // 同步 DSP 可能还在占用事件循环，无需等它读到中止消息。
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
      cleanup(message.type === "result");
      if (message.type === "result") {
        resolve(message.result);
      } else if (message.type === "aborted") {
        reject(new AudioLensError("PROCESS_ABORTED", "处理已中止"));
      } else if (message.type === "error") {
        reject(new AudioLensError(message.code, message.message));
      } else {
        reject(new AudioLensError("WORKER_ERROR", "处理响应类型错误"));
      }
    };
    worker.onerror = () => {
      if (settled) {
        return;
      }
      cleanup();
      reject(new AudioLensError("WORKER_ERROR", "处理 Worker 执行失败"));
    };
    const request: ProcessWorkerRequest = {
      type: "process",
      requestId,
      samples: copies,
      sampleRate,
      params,
      chain,
      ...(options.session && chain === "product" ? { preview: !!options.preview } : {}),
      ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
    };
    try {
      worker.postMessage(request, buffers);
    } catch (error) {
      cleanup();
      reject(toAudioLensError(error, "WORKER_ERROR"));
    }
  });
}

/**
 * 把任意异常收敛为 AudioLensError。
 *
 * @param error 异常
 * @param fallbackCode 兜底错误码
 * @returns AudioLensError
 */
export function normalizeAudioError(error: unknown, fallbackCode: "WORKER_ERROR" | "DECODE_FAILED"): AudioLensError {
  return toAudioLensError(error, fallbackCode);
}
