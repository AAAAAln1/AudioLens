/**
 * WAV 导出：双声道、按参数重采样与位深编码。
 */
import { resample } from "../audio/resample";
import { encodeWav } from "../audio/wav";
import { AudioLensError } from "../errors";
import type { ParamState } from "../params/types";
import type { ProcessResult } from "../process/types";
import { validateProcessingResult } from "../process/validate";
import { wavExportFileName } from "./filename";

/** WAV 导出结果。 */
export interface WavExport {
  /** 文件字节。 */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** 文件名。 */
  readonly fileName: string;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数（固定 2）。 */
  readonly channels: 2;
  /** 位深。 */
  readonly bitDepth: 16 | 24 | 32;
}

/**
 * 读取输出位深。
 *
 * @param raw 参数值
 * @returns 位深
 * @throws AudioLensError 非法位深
 */
function parseBitDepth(raw: unknown): 16 | 24 | 32 {
  const text = String(raw ?? "24");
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
 * 构造 WAV 导出。
 *
 * @param result 处理结果
 * @param params 参数状态
 * @param sourceFileName 原文件名
 * @returns 导出字节、文件名与格式信息
 * @throws AudioLensError 输出非法或参数非法
 */
export function buildWavExport(result: ProcessResult, params: ParamState, sourceFileName: string | null): WavExport {
  const rawSampleRate = Number(params["output.sampleRate"]?.value ?? 48000);
  if (!Number.isFinite(rawSampleRate) || rawSampleRate <= 0) {
    throw new AudioLensError("EXPORT_FAILED", `不支持的采样率：${String(rawSampleRate)}`);
  }
  const sampleRate = Math.round(rawSampleRate);
  const bitDepth = parseBitDepth(params["output.bitDepth"]?.value);
  const expectedLength = result.samples[0]?.length ?? 0;
  if (expectedLength === 0) {
    throw new AudioLensError("EXPORT_FAILED", "处理结果为空");
  }
  validateProcessingResult(result.samples, expectedLength);
  // 重采样和编码只读输入，单声道可复用同一份采样。
  let channels = result.samples;
  if (sampleRate !== result.sampleRate) {
    channels = channels.map((channel) => resample(channel, result.sampleRate, sampleRate));
  }
  if (channels.length === 1) {
    const mono = channels[0];
    if (!mono) {
      throw new AudioLensError("EXPORT_FAILED", "缺少处理结果声道");
    }
    channels = [mono, mono];
  }
  if (channels.length !== 2) {
    throw new AudioLensError("EXPORT_FAILED", `仅支持双声道导出，实际 ${channels.length}`);
  }
  const bytes = encodeWav(channels, {
    sampleRate,
    bitDepth,
    dither: bitDepth === 16 ? "tpdf" : "none",
  });
  return {
    bytes,
    fileName: wavExportFileName(sourceFileName),
    sampleRate,
    channels: 2,
    bitDepth,
  };
}
