/**
 * 处理 Worker：运行固定处理链，支持 progress / abort / result / error 消息。
 */
import { createWavStreamingSource } from "../core/audio/streaming-source";
import type { AudioSource } from "../core/audio/AudioSource";
import type { WavHeader } from "../core/audio/wav";
import { toAudioLensError, type ErrorCode } from "../core/errors";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import { process } from "../core/process/chain";
import type { ProcessChain } from "../core/process/chain-profile";
import { buildProductChainOptions } from "../core/process/product-options";
import { processProduct } from "../core/process/product-chain";
import { LevelReplay } from "../core/process/level-replay";
import type { ProcessResult } from "../core/process/types";
import type { PeakPyramid } from "../core/visual/peaks";
import { processSourceToWav, type StreamProcessResult } from "../app/streaming-jobs";

/** 处理请求。 */
export interface ProcessRequest {
  /** 消息类型。 */
  readonly type: "process";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 每声道采样。 */
  readonly samples: Float32Array[];
  /** 采样率。 */
  readonly sampleRate: number;
  /** 参数状态。 */
  readonly params: ParamState;
  /** 处理链类型；缺省为竞赛链。 */
  readonly chain?: ProcessChain;
  /** 仅可复用的 Worker 显式指定模式，试听和正式渲染互相隔离。 */
  readonly preview?: boolean;
  /** 复用已完成的处理前测量。 */
  readonly metricsBefore?: MeasurementResult;
}

/** 流式处理请求：Worker 内重建 WAV 来源并完成分块处理与导出。 */
export interface StreamRequest {
  /** 消息类型。 */
  readonly type: "stream";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 原始文件或 Blob。 */
  readonly file: Blob;
  /** 解析后的 WAV 头。 */
  readonly header: WavHeader;
  /** 展示名。 */
  readonly name: string;
  /** 参数状态。 */
  readonly params: ParamState;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 每块采样数。 */
  readonly chunkSamples?: number;
  /** 导出文件名。 */
  readonly fileName?: string | null;
  /** 复用已完成的处理前测量。 */
  readonly metricsBefore?: MeasurementResult;
  /** 仅处理前 N 个采样（预览用）。 */
  readonly limitSamples?: number;
}

/** 流式处理响应。 */
export interface StreamResultResponse {
  /** 消息类型。 */
  readonly type: "stream-result";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 流式处理产物。 */
  readonly stream: StreamProcessResult;
}

/** 中止请求。 */
export interface AbortRequest {
  /** 消息类型。 */
  readonly type: "abort";
  /** 请求 ID。 */
  readonly requestId: string;
}

/** Worker 请求。 */
export type ProcessWorkerRequest = ProcessRequest | StreamRequest | AbortRequest;

/** 进度响应。 */
export interface ProgressResponse {
  /** 消息类型。 */
  readonly type: "progress";
  /** 请求 ID。 */
  readonly requestId: string;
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

/** 成功响应。 */
export interface ProcessResultResponse {
  /** 消息类型。 */
  readonly type: "result";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 处理结果。 */
  readonly result: ProcessResult;
}

/** 中止响应。 */
export interface AbortedResponse {
  /** 消息类型。 */
  readonly type: "aborted";
  /** 请求 ID。 */
  readonly requestId: string;
}

/** 错误响应。 */
export interface ProcessErrorResponse {
  /** 消息类型。 */
  readonly type: "error";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 错误码。 */
  readonly code: ErrorCode;
  /** 错误信息。 */
  readonly message: string;
}

/** 处理 Worker 响应。 */
export type ProcessWorkerResponse =
  | ProgressResponse
  | ProcessResultResponse
  | StreamResultResponse
  | AbortedResponse
  | ProcessErrorResponse;

/**
 * 处理 Worker 会话：同一时刻只有一个活动请求，新请求会终止旧请求。
 */
export class ProcessWorkerSession {
  private controller: AbortController | null = null;
  private replay: LevelReplay | null = null;
  private activeRequestId: string | null = null;
  private readonly abortedIds = new Set<string>();
  private readonly emit: (message: ProcessWorkerResponse) => void;

  /**
   * @param emit 响应输出
   */
  constructor(emit: (message: ProcessWorkerResponse) => void) {
    this.emit = emit;
  }

  /**
   * 处理一条消息。
   *
   * @param request 请求
   * @returns 完成 Promise
   */
  async handle(request: ProcessWorkerRequest): Promise<void> {
    if (request.type === "abort") {
      this.abort(request.requestId);
      return;
    }
    if (this.activeRequestId !== null && this.activeRequestId !== request.requestId) {
      this.controller?.abort();
      this.emitAborted(this.activeRequestId);
    }
    // 从会话取走唯一一份缓存，只有任务成功且未被替换才能归还。
    const replay =
      request.type === "process" && request.chain === "product" && request.preview !== undefined
        ? this.replay?.preview === request.preview
          ? this.replay
          : new LevelReplay(request.preview)
        : null;
    this.replay = null;
    const controller = new AbortController();
    this.controller = controller;
    this.activeRequestId = request.requestId;
    const onProgress = (info: {
      readonly stageName: string;
      readonly completedStages: number;
      readonly totalStages: number;
      readonly chunkIndex?: number;
      readonly totalChunks?: number;
      readonly elapsedMs?: number;
    }): void => {
      this.emit({
        type: "progress",
        requestId: request.requestId,
        stageName: info.stageName,
        completedStages: info.completedStages,
        totalStages: info.totalStages,
        ...(info.chunkIndex !== undefined ? { chunkIndex: info.chunkIndex } : {}),
        ...(info.totalChunks !== undefined ? { totalChunks: info.totalChunks } : {}),
        ...(info.elapsedMs !== undefined ? { elapsedMs: info.elapsedMs } : {}),
      });
    };
    try {
      if (request.type === "stream") {
        const stream = await this.runStream(request, controller, onProgress);
        if (controller.signal.aborted) {
          this.emitAborted(request.requestId);
        } else {
          this.emit({ type: "stream-result", requestId: request.requestId, stream });
        }
        return;
      }
      const result =
        request.chain === "product"
          ? await processProduct(
              request.samples,
              request.sampleRate,
              request.params,
              buildProductChainOptions(request.params, request.samples, request.sampleRate, {
                signal: controller.signal,
                onStage: onProgress,
                ...(replay ? { replay } : {}),
                ...(request.metricsBefore ? { metricsBefore: request.metricsBefore } : {}),
              }),
            )
          : await process(request.samples, request.sampleRate, request.params, controller.signal, onProgress, {
              ...(request.metricsBefore ? { metricsBefore: request.metricsBefore } : {}),
            });
      if (controller.signal.aborted) {
        this.emitAborted(request.requestId);
      } else {
        this.emit({ type: "result", requestId: request.requestId, result });
        if (this.controller === controller && !controller.signal.aborted) this.replay = replay;
      }
    } catch (error) {
      const wrapped = toAudioLensError(error, "WORKER_ERROR");
      if (wrapped.code === "PROCESS_ABORTED") {
        this.emitAborted(request.requestId);
      } else {
        this.emit({
          type: "error",
          requestId: request.requestId,
          code: wrapped.code,
          message: wrapped.message,
        });
      }
    } finally {
      if (this.controller === controller) {
        this.activeRequestId = null;
        this.controller = null;
      }
    }
  }

  /**
   * 执行流式处理：Worker 内重建 WAV 来源，分块处理、测量并导出 WAV。
   *
   * @param request 流式请求
   * @param controller 中止控制器
   * @param onProgress 进度回调
   * @returns 流式产物
   */
  private async runStream(
    request: StreamRequest,
    controller: AbortController,
    onProgress: (info: {
      readonly stageName: string;
      readonly completedStages: number;
      readonly totalStages: number;
      readonly chunkIndex?: number;
      readonly totalChunks?: number;
      readonly elapsedMs?: number;
    }) => void,
  ): Promise<StreamProcessResult> {
    const source = createWavStreamingSource(request.file, request.header, request.name, {
      ...(request.chunkSamples !== undefined ? { blockSamples: request.chunkSamples } : {}),
    });
    const limit = Math.max(0, Math.min(request.limitSamples ?? source.meta.totalSamples, source.meta.totalSamples));
    const limited: AudioSource =
      limit < source.meta.totalSamples
        ? {
            meta: { ...source.meta, totalSamples: limit, name: "preview" },
            read: (start, count) => source.read(start, Math.min(count, Math.max(0, limit - start))),
            dispose: () => undefined,
          }
        : source;
    try {
      return await processSourceToWav(limited, request.sampleRate, request.params, {
        signal: controller.signal,
        onProgress,
        ...(request.chunkSamples !== undefined ? { chunkSamples: request.chunkSamples } : {}),
        ...(request.fileName !== undefined ? { fileName: request.fileName } : {}),
        ...(request.metricsBefore ? { metricsBefore: request.metricsBefore } : {}),
      });
    } finally {
      source.dispose();
    }
  }

  /**
   * 中止指定请求。
   *
   * @param requestId 请求 ID
   */
  private abort(requestId: string): void {
    if (this.activeRequestId === requestId) {
      this.controller?.abort();
    }
    this.emitAborted(requestId);
  }

  /**
   * 发送一次 aborted 响应。
   *
   * @param requestId 请求 ID
   */
  private emitAborted(requestId: string): void {
    if (this.abortedIds.has(requestId)) {
      return;
    }
    this.abortedIds.add(requestId);
    this.emit({ type: "aborted", requestId });
  }
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<ProcessWorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
}

/**
 * 收集输出缓冲区以 transferable 方式传递。
 *
 * @param samples 输出声道
 * @returns 缓冲区列表
 */
export function collectTransferables(samples: readonly Float32Array[]): Transferable[] {
  return samples.map((channel) => channel.buffer as Transferable);
}

/**
 * 收集峰值金字塔缓冲区以 transferable 方式传递。
 *
 * @param peaks 峰值金字塔
 * @returns 缓冲区列表
 */
export function collectPeakTransferables(peaks: PeakPyramid): Transferable[] {
  const buffers: Transferable[] = [];
  for (const level of peaks.levels) {
    for (const channel of level.min) {
      buffers.push(channel.buffer as Transferable);
    }
    for (const channel of level.max) {
      buffers.push(channel.buffer as Transferable);
    }
    for (const channel of level.rms) {
      buffers.push(channel.buffer as Transferable);
    }
  }
  return buffers;
}

const workerScope = (() => {
  if (typeof self === "undefined" || typeof window !== "undefined") {
    return null;
  }
  const candidate = self as unknown as Partial<WorkerScope>;
  return typeof candidate.postMessage === "function" ? (candidate as WorkerScope) : null;
})();

if (workerScope) {
  const session = new ProcessWorkerSession((message) => {
    const transfer =
      message.type === "result"
        ? collectTransferables(message.result.samples)
        : message.type === "stream-result"
          ? collectPeakTransferables(message.stream.peaks)
          : [];
    workerScope.postMessage(message, transfer);
  });
  workerScope.onmessage = (event: MessageEvent<ProcessWorkerRequest>) => {
    void session.handle(event.data);
  };
}
