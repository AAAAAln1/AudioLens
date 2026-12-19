/**
 * 封装后验证：检查画面、轨道、时间轴和音频质量。
 */
import { AudioLensError } from "../errors";
import type { VideoProbe } from "./probe";

/** 验证输入。 */
export interface MuxVerifyInput {
  /** 输出字节数。 */
  readonly outputBytes: number;
  /** 输入探测。 */
  readonly before: VideoProbe;
  /** 输出探测。 */
  readonly after: VideoProbe;
  /** 处理后 LUFS。 */
  readonly lufs: number;
  /** 目标 LUFS。 */
  readonly targetLufs: number;
  /** 处理后真峰值 dBTP。 */
  readonly truePeakDbtp: number;
  /** 原音频采样点数。 */
  readonly originalSamples: number;
  /** 处理后音频采样点数。 */
  readonly processedSamples: number;
}

/** 验证报告。 */
export interface MuxVerifyReport {
  /** 是否通过。 */
  readonly pass: boolean;
  /** 失败项。 */
  readonly failures: readonly string[];
}

// 抵消两个浮点数相减的舍入误差，例如 -15.7 与 -16 的偏差恰为 0.3 LU。
function outsideTolerance(a: number, b: number, limit: number): boolean {
  const rounding = Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
  return !Number.isFinite(a - b) || Math.abs(a - b) > limit + rounding;
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * 验证封装结果。
 *
 * @param input 验证输入
 * @returns 报告
 */
export function verifyMux(input: MuxVerifyInput): MuxVerifyReport {
  const failures: string[] = [];
  if (!validCount(input.outputBytes)) {
    failures.push("OUTPUT_EMPTY");
  }
  if (!input.after.hasVideo) {
    failures.push("VIDEO_STREAM_MISSING");
  }
  if (!input.after.hasAudio) {
    failures.push("AUDIO_STREAM_MISSING");
  }
  if (
    input.after.videoStreams.length !== 1 ||
    input.after.audioStreams.length !== 1 ||
    input.after.audioCodec !== "aac"
  ) {
    failures.push("OUTPUT_TRACKS_INVALID");
  }
  const beforeVideo = input.before.videoStreams[0];
  const afterVideo = input.after.videoStreams[0];
  if (beforeVideo && afterVideo) {
    if (
      outsideTolerance(beforeVideo.start ?? 0, afterVideo.start ?? 0, 0.002) ||
      (beforeVideo.duration &&
        afterVideo.duration &&
        outsideTolerance(beforeVideo.duration, afterVideo.duration, 0.002))
    ) {
      failures.push("VIDEO_TIMING_CHANGED");
    }
    if (beforeVideo.codec !== afterVideo.codec) {
      failures.push("VIDEO_CODEC_CHANGED");
    }
    if (beforeVideo.width !== afterVideo.width || beforeVideo.height !== afterVideo.height) {
      failures.push("VIDEO_RESOLUTION_CHANGED");
    }
    if (beforeVideo.frameRate !== afterVideo.frameRate) {
      failures.push("VIDEO_FRAMERATE_CHANGED");
    }
    if (beforeVideo.frameCount !== afterVideo.frameCount) {
      failures.push("VIDEO_FRAMECOUNT_CHANGED");
    }
    const beforeKeys = beforeVideo.keyframeOrder ?? [];
    const afterKeys = afterVideo.keyframeOrder ?? [];
    if (beforeKeys.length !== afterKeys.length || beforeKeys.some((value, index) => value !== afterKeys[index])) {
      failures.push("VIDEO_KEYFRAME_ORDER_CHANGED");
    }
  }
  if (input.after.sampleRate !== 48000) {
    failures.push("AUDIO_SAMPLE_RATE_INVALID");
  }
  if (input.after.channels !== 2) {
    failures.push("AUDIO_CHANNELS_INVALID");
  }
  if (
    !validCount(input.processedSamples) ||
    !validCount(input.originalSamples) ||
    Math.abs(input.processedSamples - input.originalSamples) > 2048
  ) {
    failures.push("AUDIO_SAMPLE_COUNT_MISMATCH");
  }
  if (outsideTolerance(input.lufs, input.targetLufs, 0.3)) {
    failures.push("AUDIO_LUFS_MISS");
  }
  if (!Number.isFinite(input.truePeakDbtp) || input.truePeakDbtp > -1.0) {
    failures.push("AUDIO_TRUE_PEAK_OVER");
  }
  return { pass: failures.length === 0, failures };
}

/**
 * 断言封装验证通过。
 *
 * @param report 报告
 * @throws AudioLensError 验证失败
 */
export function assertMuxVerified(report: MuxVerifyReport): void {
  if (!report.pass) {
    throw new AudioLensError("MUX_VERIFY_FAILED", `封装验证失败：${report.failures.join(", ")}`);
  }
}
