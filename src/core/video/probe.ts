/**
 * 视频探测（Phase 15）：ffprobe 元数据映射与流校验。
 */
import { AudioLensError } from "../errors";

/** 流信息。 */
export interface StreamInfo {
  /** 流索引。 */
  readonly index: number;
  /** 编码。 */
  readonly codec: string;
  /** 宽度。 */
  readonly width?: number;
  /** 高度。 */
  readonly height?: number;
  /** 帧率。 */
  readonly frameRate?: number;
  /** 帧数。 */
  readonly frameCount?: number;
  /** 关键帧顺序（帧索引）。 */
  readonly keyframeOrder?: readonly number[];
  /** 采样率。 */
  readonly sampleRate?: number;
  /** 声道数。 */
  readonly channels?: number;
  /** 相对容器起点的时间，单位秒。 */
  readonly start?: number;
  readonly duration?: number;
}

/** 探测结果。 */
export interface VideoProbe {
  /** 时长采样数。 */
  readonly durationSamples: number;
  /** 视频流。 */
  readonly videoStreams: readonly StreamInfo[];
  /** 音频流。 */
  readonly audioStreams: readonly StreamInfo[];
  /** 容器。 */
  readonly container: string;
  /** 视频编码。 */
  readonly videoCodec: string;
  /** 音频编码。 */
  readonly audioCodec: string;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channels: number;
  /** 是否含视频。 */
  readonly hasVideo: boolean;
  /** 是否含音频。 */
  readonly hasAudio: boolean;
}

/** ffprobe 风格输入。 */
export interface ProbeInput {
  /** 容器。 */
  readonly container: string;
  /** 视频流。 */
  readonly videoStreams: readonly StreamInfo[];
  /** 音频流。 */
  readonly audioStreams: readonly StreamInfo[];
  /** 时长采样数。 */
  readonly durationSamples: number;
}

/**
 * 构造探测结果。
 *
 * @param input 元数据
 * @returns 探测结果
 */
export function buildProbe(input: ProbeInput): VideoProbe {
  const video = input.videoStreams[0];
  const audio = input.audioStreams[0];
  return {
    durationSamples: input.durationSamples,
    videoStreams: input.videoStreams,
    audioStreams: input.audioStreams,
    container: input.container,
    videoCodec: video?.codec ?? "",
    audioCodec: audio?.codec ?? "",
    sampleRate: audio?.sampleRate ?? 0,
    channels: audio?.channels ?? 0,
    hasVideo: input.videoStreams.length > 0,
    hasAudio: input.audioStreams.length > 0,
  };
}

/**
 * 断言探测结果可用。
 *
 * @param probe 探测结果
 * @throws AudioLensError 缺少视频或音频流
 */
export function assertProbeUsable(probe: VideoProbe): void {
  if (!probe.hasVideo) {
    throw new AudioLensError("NO_VIDEO_STREAM", "视频文件不包含视频流");
  }
  if (!probe.hasAudio) {
    throw new AudioLensError("NO_AUDIO_STREAM", "视频文件不包含音频流");
  }
}

export type MediaInput = Uint8Array | Blob;

/** File / Blob 可直接挂载到 Worker，避免把整段原片复制到 JS 堆。 */
export interface FFmpegBridge {
  /** 加载资源；progress 回调报告状态。 */
  load(onProgress?: (stage: string) => void): Promise<void>;
  /** 探测。 */
  probe(input: MediaInput): Promise<VideoProbe>;
  /** 提取音轨为 WAV。 */
  extract(input: MediaInput): Promise<Uint8Array>;
  /** 从原片选取预览画面，取帧失败不影响声音处理。 */
  poster?(input: MediaInput, probe: VideoProbe): Blob | null;
  /** 封装视频与音频。 */
  mux(video: MediaInput, audio: MediaInput): Promise<Uint8Array>;
}

/**
 * 无资产时的桥接：所有操作返回 FFMPEG_MISSING。
 */
export class UnavailableFfmpegBridge implements FFmpegBridge {
  async load(): Promise<void> {
    throw new AudioLensError("FFMPEG_MISSING", "本地 ffmpeg.wasm 资产未安装");
  }

  async probe(): Promise<VideoProbe> {
    throw new AudioLensError("FFMPEG_MISSING", "本地 ffmpeg.wasm 资产未安装");
  }

  async extract(): Promise<Uint8Array> {
    throw new AudioLensError("FFMPEG_MISSING", "本地 ffmpeg.wasm 资产未安装");
  }

  async mux(): Promise<Uint8Array> {
    throw new AudioLensError("FFMPEG_MISSING", "本地 ffmpeg.wasm 资产未安装");
  }
}
