/**
 * 流式处理编排：优先在 Worker 内完成分块处理与导出，Worker 不可用时回退主线程。
 */
import type { AudioSource } from "../core/audio/AudioSource";
import { WavStreamingSource } from "../core/audio/streaming-source";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import type { ProcessProgress } from "./audio-jobs";
import type { StreamProcessResult } from "./streaming-jobs";
import { processStreamingInWorker } from "./streaming-worker";

/** 流式渲染选项。 */
export interface StreamingRenderOptions {
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 块采样数。 */
  readonly chunkSamples?: number;
  /** 导出文件名。 */
  readonly fileName?: string | null;
  /** 复用处理前测量。 */
  readonly metricsBefore?: MeasurementResult;
  /** 仅处理前 N 个采样（预览用）。 */
  readonly limitSamples?: number;
  /** 进度回调。 */
  readonly onProgress?: (info: ProcessProgress) => void;
}

/**
 * 渲染流式来源为 WAV。
 *
 * @param source 音频来源
 * @param sampleRate 采样率
 * @param params 参数
 * @param options 选项
 * @returns 流式产物
 */
export async function renderStreaming(
  source: AudioSource,
  sampleRate: number,
  params: ParamState,
  options: StreamingRenderOptions = {},
): Promise<StreamProcessResult> {
  if (source instanceof WavStreamingSource) {
    const workerResult = await processStreamingInWorker(source, sampleRate, params, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.chunkSamples !== undefined ? { chunkSamples: options.chunkSamples } : {}),
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
      ...(options.limitSamples !== undefined ? { limitSamples: options.limitSamples } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    if (workerResult) {
      return workerResult;
    }
  }
  const limit = Math.min(source.meta.totalSamples, options.limitSamples ?? source.meta.totalSamples);
  const limited: AudioSource =
    limit < source.meta.totalSamples
      ? {
          meta: { ...source.meta, totalSamples: limit, name: "preview" },
          read: (start, count) => source.read(start, Math.min(count, Math.max(0, limit - start))),
          dispose: () => undefined,
        }
      : source;
  const { processSourceToWav } = await import("./streaming-jobs");
  return processSourceToWav(limited, sampleRate, params, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.chunkSamples !== undefined ? { chunkSamples: options.chunkSamples } : {}),
    ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
    ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
  });
}
