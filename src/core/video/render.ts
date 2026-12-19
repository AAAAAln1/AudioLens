import limits from "../../../config/limits.json";
import { decodeWav } from "../audio/wav";
import { encodeWav } from "../audio/wav-encode";
import { integratedLufs, truePeakDbtp } from "../dsp/loudness";
import { AudioLensError } from "../errors";
import { muxTracks } from "./mux";
import { assertProbeUsable, type FFmpegBridge, type MediaInput, type VideoProbe } from "./probe";
import { assertMuxVerified, verifyMux } from "./verify";

export interface VideoRender {
  video: MediaInput;
  videoName: string;
  audio: Blob | { samples: Float32Array[]; sampleRate: number };
  before: VideoProbe;
  originalSamples: number;
  targetLufs: number;
}

export function mediaSize(input: MediaInput): number {
  return input instanceof Blob ? input.size : input.byteLength;
}

export function renderSize(job: VideoRender): number {
  const { audio, video } = job;
  const wavSize = audio instanceof Blob ? audio.size : audio.samples.reduce((sum, ch) => sum + ch.byteLength, 44);
  return mediaSize(video) + wavSize;
}

export function checkVideoSize(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes > limits.maxVideoBytes) {
    throw new AudioLensError("VIDEO_TOO_LARGE", "原片和处理音轨合计不能超过 1 GiB，请缩短视频后再试");
  }
}

/** 与已发布的实际渲染结果比对，手动关闭响度归一时也不改动用户的音量。 */
export async function renderVideo(job: VideoRender, bridge: FFmpegBridge, report: (stage: string) => void) {
  assertProbeUsable(job.before);
  checkVideoSize(renderSize(job));
  const { audio } = job;
  const wav = audio instanceof Blob ? audio : encodeWav(audio.samples, { sampleRate: audio.sampleRate, bitDepth: 32 });
  const result = await muxTracks(job.video, wav, job.videoName, bridge);
  const after = await bridge.probe(result.output);
  assertProbeUsable(after);
  // 重新解码最终 AAC，不能把编码前的 PCM 测量值当作成片的证据。
  const decoded = decodeWav(await bridge.extract(result.output));
  report("核对画面、时长和音量");
  const lufs = integratedLufs(decoded.samples, decoded.sampleRate);
  const peak = truePeakDbtp(decoded.samples, decoded.sampleRate);
  const verification = verifyMux({
    outputBytes: result.output.byteLength,
    before: job.before,
    after,
    lufs: lufs === -Infinity ? -120 : lufs,
    targetLufs: job.targetLufs,
    truePeakDbtp: peak === -Infinity ? -120 : peak,
    originalSamples: job.originalSamples,
    processedSamples: decoded.samples[0]?.length ?? 0,
  });
  if (verification.failures.includes("AUDIO_TRUE_PEAK_OVER")) {
    throw new AudioLensError("MUX_VERIFY_FAILED", "编码后峰值偏高。请把目标真峰值调低 1 dB，重新生成后再导出");
  }
  assertMuxVerified(verification);
  return result;
}
