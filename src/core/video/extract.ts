/**
 * 音轨提取（Phase 15）：ffmpeg.wasm 提取第一条音频流为 48kHz 双声道 32-bit float WAV。
 */
import { AudioLensError } from "../errors";
import { assertProbeUsable, type FFmpegBridge, type MediaInput, type VideoProbe } from "./probe";

/** 提取结果。 */
export interface ExtractResult {
  /** WAV 字节。 */
  readonly wav: Uint8Array;
  /** 输入探测。 */
  readonly probe: VideoProbe;
}

/**
 * 构造提取参数。
 *
 * @param inputName 输入文件名
 * @param outputName 输出文件名
 * @returns 参数
 */
export function buildExtractArgs(inputName: string, outputName: string): string[] {
  // 保留音轨相对容器的延迟，避免首段静音在回封时被丢弃。
  return [
    "-protocol_whitelist",
    "file",
    "-i",
    inputName,
    "-map",
    "0:a:0",
    "-vn",
    "-af",
    "aresample=48000:async=1:first_pts=0",
    "-ac",
    "2",
    "-ar",
    "48000",
    "-c:a",
    "pcm_f32le",
    outputName,
  ];
}

/**
 * 提取输出文件名。
 *
 * @param inputName 输入文件名
 * @returns WAV 文件名
 */
export function extractOutputName(inputName: string): string {
  const base = inputName.replace(/\.[^.]+$/, "");
  return `${base}-audiolens.wav`;
}

/**
 * 提取音轨。
 *
 * @param input 视频字节
 * @param bridge ffmpeg 桥接
 * @returns 提取结果
 * @throws AudioLensError 缺少音频流或提取失败
 */
export async function extractAudio(
  input: MediaInput,
  bridge: FFmpegBridge,
  allowAudioOnly = false,
): Promise<ExtractResult> {
  const probe = await bridge.probe(input);
  if (!allowAudioOnly || !probe.hasAudio) assertProbeUsable(probe);
  try {
    const wav = await bridge.extract(input);
    return { wav, probe };
  } catch (error) {
    if (error instanceof AudioLensError) {
      throw error;
    }
    throw new AudioLensError("EXTRACT_FAILED", error instanceof Error ? error.message : "音轨提取失败");
  }
}
