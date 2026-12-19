/**
 * 音轨替换（Phase 15）：视频流复制 + AAC 320kbps 封装，禁止覆盖原文件。
 */
import { AudioLensError } from "../errors";
import type { FFmpegBridge, MediaInput } from "./probe";

/** 封装结果。 */
export interface MuxResult {
  /** 输出字节。 */
  readonly output: Uint8Array;
  /** 输出文件名。 */
  readonly outputName: string;
}

/**
 * 构造封装参数。
 *
 * @param videoName 视频文件名
 * @param audioName 音频文件名
 * @param outputName 输出文件名
 * @returns 参数
 */
export function buildMuxArgs(videoName: string, audioName: string, outputName: string): string[] {
  return [
    "-protocol_whitelist",
    "file",
    "-i",
    videoName,
    "-protocol_whitelist",
    "file",
    "-i",
    audioName,
    "-map",
    "0:V:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-b:a",
    "320k",
    "-map_metadata",
    "0",
    "-movflags",
    "+faststart",
    // 不能按最短流截断，原片尾部可能有无声画面。
    outputName,
  ];
}

/**
 * 输出文件名：`<原名>-audiolens.mp4`。
 *
 * @param videoName 输入文件名
 * @returns 输出文件名
 */
export function muxOutputName(videoName: string): string {
  const base = videoName.replace(/\.[^.]+$/, "");
  return `${base}-audiolens.mp4`;
}

/**
 * 生成一次性封装确认令牌。
 *
 * @param videoId 视频 ID
 * @param audioId 音频 ID
 * @param paramsHash 参数哈希
 * @returns 令牌
 */
export function createMuxApprovalToken(videoId: string, audioId: string, paramsHash: string): string {
  const seed = `${videoId}|${audioId}|${paramsHash}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `mux-${hash.toString(16).padStart(8, "0")}-${Date.now().toString(36)}`;
}

/**
 * 封装视频与音频。
 *
 * @param video 视频字节
 * @param audio 处理后音频字节
 * @param videoName 视频文件名
 * @param bridge ffmpeg 桥接
 * @returns 结果
 * @throws AudioLensError 输出名冲突或封装失败
 */
export async function muxTracks(
  video: MediaInput,
  audio: MediaInput,
  videoName: string,
  bridge: FFmpegBridge,
): Promise<MuxResult> {
  const outputName = muxOutputName(videoName);
  if (outputName === videoName) {
    throw new AudioLensError("MUX_VERIFY_FAILED", "输出文件不得覆盖原文件");
  }
  try {
    const output = await bridge.mux(video, audio);
    return { output, outputName };
  } catch (error) {
    if (error instanceof AudioLensError) {
      throw error;
    }
    throw new AudioLensError("MUX_VERIFY_FAILED", error instanceof Error ? error.message : "封装失败");
  }
}
