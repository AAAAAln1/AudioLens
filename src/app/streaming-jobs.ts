/**
 * 流式处理任务：音频来源 → 分块处理 → 流式 WAV Blob + 峰值金字塔。
 *
 * 不驻留整段处理结果；导出与 A/B 直接使用生成的 Blob。
 */
import type { AudioSource } from "../core/audio/AudioSource";
import { AudioLensError } from "../core/errors";
import { partsToBlob, WavStreamWriter } from "../core/export/wav-stream";
import type { ParamState } from "../core/params/types";
import { processProduct } from "../core/process/product-chain";
import type { ProcessResult } from "../core/process/types";
import { StreamingPeakBuilder, type PeakPyramid } from "../core/visual/peaks";
import { wavExportFileName } from "../core/export/filename";

/** 流式处理结果。 */
export interface StreamProcessResult {
  /** 处理结果（samples 为空）。 */
  readonly result: ProcessResult;
  /** 处理后的 WAV。 */
  readonly blob: Blob;
  /** 处理后峰值金字塔。 */
  readonly peaks: PeakPyramid;
  /** 位深。 */
  readonly bitDepth: 16 | 24 | 32;
  /** 文件名。 */
  readonly fileName: string;
}

/** 流式处理选项。 */
export interface StreamProcessOptions {
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 进度回调。 */
  readonly onProgress?: (info: { stageName: string; completedStages: number; totalStages: number }) => void;
  /** 块采样数。 */
  readonly chunkSamples?: number;
  /** 源文件名。 */
  readonly fileName?: string | null;
  /** 复用处理前测量。 */
  readonly metricsBefore?: import("../core/measure/types").MeasurementResult;
}

/**
 * 解析输出位深。
 *
 * @param params 参数
 * @returns 位深
 * @throws AudioLensError 非法位深
 */
function parseBitDepth(params: ParamState): 16 | 24 | 32 {
  const text = String(params["output.bitDepth"]?.value ?? "24");
  if (text === "16") {
    return 16;
  }
  if (text === "32") {
    return 32;
  }
  if (text === "24") {
    return 24;
  }
  throw new AudioLensError("EXPORT_FAILED", `不支持的位深：${text}`);
}

/**
 * 执行流式处理并生成 WAV。
 *
 * @param source 音频来源
 * @param sampleRate 采样率
 * @param params 参数
 * @param options 选项
 * @returns 处理结果、Blob 与峰值
 * @throws AudioLensError 处理失败或中止
 */
export async function processSourceToWav(
  source: AudioSource,
  sampleRate: number,
  params: ParamState,
  options: StreamProcessOptions = {},
): Promise<StreamProcessResult> {
  const bitDepth = parseBitDepth(params);
  const writer = new WavStreamWriter({
    sampleRate,
    bitDepth,
    channels: source.meta.channels,
    dither: bitDepth === 16 ? "tpdf" : "none",
  });
  const peaks = new StreamingPeakBuilder(source.meta.channels, source.meta.totalSamples);
  const result = await processProduct(source, sampleRate, params, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.chunkSamples ? { chunkSamples: options.chunkSamples } : {}),
    ...(options.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
    ...(options.onProgress ? { onStage: options.onProgress } : {}),
    onOutput: (chunk) => {
      writer.write(chunk);
      peaks.push(chunk);
    },
  });
  const blob = partsToBlob(writer.finish());
  return {
    result,
    blob,
    peaks: peaks.finish(sampleRate),
    bitDepth,
    fileName: wavExportFileName(options.fileName ?? null),
  };
}
