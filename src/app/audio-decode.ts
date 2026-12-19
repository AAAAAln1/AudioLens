/**
 * 浏览器音频解码与导入容量协商。
 *
 * 流程：扩展名校验 → 头部探测（WAV 读取 64KB 前缀）→ 容量判定 → 解码或流式来源。
 * 不设固定字节/采样点上限：容量只决定「整段驻留」还是「按块读取」。
 */
import limits from "../../config/limits.json";
import { AudioLensError, toAudioLensError } from "../core/errors";
import type { AudioSource } from "../core/audio/AudioSource";
import { MemoryAudioSource } from "../core/audio/AudioSource";
import {
  assessCapacity,
  capacityError,
  formatBytesLabel,
  formatDurationLabel,
  resolveMemoryBudget,
  streamingUnavailableError,
  type CapacityVerdict,
  type MemoryBudgetOverride,
} from "../core/audio/import-budget";
import { createWavStreamingSource } from "../core/audio/streaming-source";
import { decodeWav, probeWavHeader, totalFramesOf, type WavHeader } from "../core/audio/wav";
import { canReadBlob, readBlobBytes } from "../core/audio/blob-bytes";
import { VIDEO_EXTENSIONS } from "./workspace/types";

/** 允许的文件扩展名。 */
export const SUPPORTED_EXTENSIONS = [".wav", ".mp3", ".m4a", ...VIDEO_EXTENSIONS] as const;
export const MEDIA_ACCEPT = SUPPORTED_EXTENSIONS.join(",");

/** 头部探测初始读取字节数。 */
export const HEADER_PROBE_BYTES = 64 * 1024;

/** 头部探测最大读取字节数。 */
const HEADER_PROBE_MAX_BYTES = 8 * 1024 * 1024;

/** 解码后的音频。 */
export interface DecodedAudio {
  /** 从视频提取出的音轨用于长音频原声播放。 */
  readonly playbackFile?: File;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channels: number;
  /** 每声道采样点数。 */
  readonly samplesPerChannel: number;
  /** 每声道采样；流式模式下为空数组。 */
  readonly samples: Float32Array[];
  /** 导入模式。 */
  readonly mode: "memory" | "streaming";
  /** 音频来源（两种模式都有）。 */
  readonly source: AudioSource;
  /** 容量判定结果。 */
  readonly verdict: CapacityVerdict;
  /** 是否长音频（超过提示阈值）。 */
  readonly longAudio: boolean;
}

/** WAV 头部探测结果。 */
export interface WavFileProbe {
  /** 类型。 */
  readonly kind: "wav";
  /** 头信息。 */
  readonly header: WavHeader;
}

/** 非 WAV 探测结果。 */
export interface OtherFileProbe {
  /** 类型。 */
  readonly kind: "other";
}

/** 探测结果。 */
export type FileProbe = WavFileProbe | OtherFileProbe;

/** 解码选项。 */
export interface DecodeOptions {
  /** 预算覆盖（部署或测试注入）。 */
  readonly budget?: MemoryBudgetOverride;
  /** 强制整段解码（即使超出预算），用于兼容性排查。 */
  readonly forceMemory?: boolean;
  /** 覆盖流式可用性（部署可关闭流式路径）。 */
  readonly streamingAvailable?: boolean;
}

/**
 * 判断扩展名是否受支持。
 *
 * @param fileName 文件名
 * @returns 是否受支持
 */
export function isSupportedFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * 校验文件扩展名。
 *
 * @param file 文件
 * @throws AudioLensError 不支持
 */
export function validateAudioFile(file: File): void {
  if (!isSupportedFileName(file.name)) {
    throw new AudioLensError("UNSUPPORTED_FORMAT", "支持 WAV、MP3、M4A 及 MP4、MOV、MKV、WebM 视频", {
      fileName: file.name,
    });
  }
}

/**
 * 判断环境是否支持流式切片读取。
 *
 * @returns 是否支持
 */
export function isStreamingAvailable(): boolean {
  if (typeof Blob === "undefined" || typeof Blob.prototype.slice !== "function") {
    return false;
  }
  return canReadBlob();
}

/**
 * 读取文件前缀。
 *
 * @param file 文件
 * @param length 字节数
 * @returns 前缀字节
 */
async function readPrefix(file: File, length: number): Promise<Uint8Array> {
  const end = Math.min(file.size, length);
  return readBlobBytes(file.slice(0, end));
}

/**
 * 探测文件：WAV 读取最小必要头部字节，避免整文件读入。
 *
 * @param file 文件
 * @returns 探测结果
 * @throws AudioLensError 头部损坏
 */
export async function probeAudioFile(file: File): Promise<FileProbe> {
  if (!file.name.toLowerCase().endsWith(".wav")) {
    return { kind: "other" };
  }
  let bytesToRead = Math.min(file.size, HEADER_PROBE_BYTES);
  let lastError: AudioLensError | null = null;
  while (bytesToRead > 0) {
    const prefix = await readPrefix(file, bytesToRead);
    const probe = probeWavHeader(prefix, { complete: bytesToRead >= file.size });
    if (probe.header) {
      return { kind: "wav", header: probe.header };
    }
    if (probe.error) {
      lastError = probe.error;
      break;
    }
    if (bytesToRead >= file.size || bytesToRead >= HEADER_PROBE_MAX_BYTES) {
      break;
    }
    bytesToRead = Math.min(file.size, Math.max(bytesToRead * 4, HEADER_PROBE_BYTES));
  }
  throw lastError ?? new AudioLensError("DECODE_FAILED", "无法解析 WAV 头部");
}

/**
 * 校验声道数与采样率。
 *
 * @param sampleRate 采样率
 * @param channels 声道数
 * @param fileName 文件名
 * @throws AudioLensError 不支持
 */
function validateFormat(sampleRate: number, channels: number, fileName: string): void {
  if (channels < 1 || channels > limits.maxChannels) {
    throw new AudioLensError("UNSUPPORTED_FORMAT", `不支持的声道数：${channels}`, { fileName });
  }
  if (sampleRate < limits.minSampleRate || sampleRate > limits.maxSampleRate) {
    throw new AudioLensError("UNSUPPORTED_FORMAT", `不支持的采样率：${sampleRate}`, { fileName });
  }
}

/**
 * 判断是否长音频。
 *
 * @param samples 每声道采样数
 * @param sampleRate 采样率
 * @returns 是否长音频
 */
function isLongAudio(samples: number, sampleRate: number): boolean {
  return sampleRate > 0 && samples / sampleRate > limits.longAudioWarnSeconds;
}

/**
 * 解码 WAV：容量足够时整段读入并解码；超出容量时返回流式来源。
 *
 * @param file 文件
 * @param header 头信息
 * @param options 选项
 * @returns 解码结果
 * @throws AudioLensError 解码失败或容量不足
 */
async function decodeWavFile(file: File, header: WavHeader, options: DecodeOptions): Promise<DecodedAudio> {
  const totalSamples = totalFramesOf(header);
  const streamingAvailable = options.streamingAvailable ?? isStreamingAvailable();
  const verdict = assessCapacity({
    totalSamples,
    channels: header.channels,
    sampleRate: header.sampleRate,
    fileBytes: file.size,
    streamingAvailable,
    ...(options.budget ? { budget: options.budget } : {}),
  });
  validateFormat(header.sampleRate, header.channels, file.name);
  if (verdict.mode === "unavailable" && !options.forceMemory) {
    throw capacityError(verdict, file.name);
  }
  if (verdict.mode === "streaming" && !options.forceMemory) {
    if (!streamingAvailable) {
      throw streamingUnavailableError("缺少 Blob 切片读取能力", file.name);
    }
    const source = createWavStreamingSource(file, header, file.name, { blockSamples: limits.chunkSamples });
    return {
      sampleRate: header.sampleRate,
      channels: header.channels,
      samplesPerChannel: totalSamples,
      samples: [],
      mode: "streaming",
      source,
      verdict,
      longAudio: isLongAudio(totalSamples, header.sampleRate),
    };
  }
  let bytes: Uint8Array | null = await readBlobBytes(file);
  try {
    const wav = decodeWav(bytes);
    const samples = wav.samples;
    const decoded: DecodedAudio = {
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      samplesPerChannel: samples[0]?.length ?? 0,
      samples,
      mode: "memory",
      source: new MemoryAudioSource(samples, wav.sampleRate, file.name),
      verdict,
      longAudio: isLongAudio(samples[0]?.length ?? 0, wav.sampleRate),
    };
    return decoded;
  } finally {
    // 解码完成后立即释放原始字节引用，降低解码峰值驻留。
    bytes = null;
  }
}

/**
 * 判断环境是否提供 AudioContext。
 *
 * @returns 是否可用
 */
function hasAudioContext(): boolean {
  return typeof AudioContext !== "undefined";
}

/**
 * 构造压缩格式的可读说明（含实际文件大小与预算）。
 *
 * @param file 文件
 * @param options 选项
 * @returns 说明
 */
function compressedCapacityHint(file: File, options: DecodeOptions): string {
  const budget = resolveMemoryBudget(options.budget ?? {});
  return `文件 ${formatBytesLabel(file.size)}，可用预算约 ${formatBytesLabel(budget.budgetBytes)}`;
}

/**
 * 解码音频文件。
 *
 * @param file 文件
 * @param options 选项
 * @returns 解码结果
 * @throws AudioLensError 解码失败或容量不足
 */
export async function decodeAudioFile(file: File, options: DecodeOptions = {}): Promise<DecodedAudio> {
  validateAudioFile(file);
  if (file.name.toLowerCase().endsWith(".wav")) {
    try {
      const probe = await probeAudioFile(file);
      if (probe.kind === "wav") {
        return await decodeWavFile(file, probe.header, options);
      }
    } catch (error) {
      if (error instanceof AudioLensError && error.code !== "DECODE_FAILED") {
        throw error;
      }
      // 非标准 WAV：交给浏览器解码器再尝试一次。
    }
  }
  if (!hasAudioContext()) {
    throw new AudioLensError("DECODE_FAILED", "当前浏览器不支持音频解码", { fileName: file.name });
  }
  const verdict = assessCapacity({
    totalSamples: null,
    channels: limits.maxChannels,
    sampleRate: 48000,
    fileBytes: file.size,
    streamingAvailable: false,
    ...(options.budget ? { budget: options.budget } : {}),
  });
  let bytes: Uint8Array | null = await readBlobBytes(file);
  const context = new AudioContext();
  try {
    const payload =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const buffer = await context.decodeAudioData(payload);
    validateFormat(buffer.sampleRate, buffer.numberOfChannels, file.name);
    const samples: Float32Array[] = [];
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      // decodeAudioData 返回的 AudioBuffer 由本函数独占，直接持有其声道数据，避免整段复制。
      samples.push(buffer.getChannelData(channel));
    }
    return {
      sampleRate: buffer.sampleRate,
      channels: buffer.numberOfChannels,
      samplesPerChannel: buffer.length,
      samples,
      mode: "memory",
      source: new MemoryAudioSource(samples, buffer.sampleRate, file.name),
      verdict,
      longAudio: isLongAudio(buffer.length, buffer.sampleRate),
    };
  } catch (error) {
    if (error instanceof AudioLensError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/out of memory|allocation failed|array buffer allocation/i.test(message)) {
      throw new AudioLensError(
        "FILE_TOO_LARGE",
        `解码失败：设备内存不足（${compressedCapacityHint(file, options)}）。建议关闭其他程序后重试，或将素材拆分为多段。`,
        { fileName: file.name, fileBytes: file.size },
      );
    }
    throw toAudioLensError(error, "DECODE_FAILED");
  } finally {
    bytes = null;
    try {
      await context.close();
    } catch {
      // 关闭失败不影响解码结果。
    }
  }
}

/**
 * 由已在内存中的声道构造解码结果（样片与工作区复用）。
 *
 * @param samples 声道
 * @param sampleRate 采样率
 * @param name 展示名
 * @returns 解码结果
 */
export function createDecodedAudio(samples: Float32Array[], sampleRate: number, name: string): DecodedAudio {
  const totalSamples = samples[0]?.length ?? 0;
  const budget = resolveMemoryBudget();
  const verdict: CapacityVerdict = {
    mode: "memory",
    requiredBytes: totalSamples * samples.length * 4,
    budgetBytes: budget.budgetBytes,
    capacitySamples: totalSamples,
    durationSeconds: sampleRate > 0 ? totalSamples / sampleRate : 0,
    fileBytes: 0,
    source: budget.source,
    message: null,
  };
  return {
    sampleRate,
    channels: samples.length,
    samplesPerChannel: totalSamples,
    samples,
    mode: "memory",
    source: new MemoryAudioSource(samples, sampleRate, name),
    verdict,
    longAudio: isLongAudio(totalSamples, sampleRate),
  };
}

/**
 * 生成导入容量摘要文本（UI 展示用）。
 *
 * @param verdict 容量判定
 * @param sampleRate 采样率
 * @param totalSamples 采样数
 * @returns 文本
 */
export function describeCapacity(verdict: CapacityVerdict, sampleRate: number, totalSamples: number): string {
  const duration = sampleRate > 0 ? formatDurationLabel(totalSamples / sampleRate) : "未知";
  return `时长 ${duration} · 预算 ${formatBytesLabel(verdict.budgetBytes)} · ${
    verdict.mode === "streaming" ? "流式分块" : "整段驻留"
  }`;
}
