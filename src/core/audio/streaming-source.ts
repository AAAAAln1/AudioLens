/**
 * WAV 流式来源：按 data 块偏移直接切片读取并解码，不把整文件读入内存。
 *
 * 仅 WAV 支持随机切片解码；压缩格式（MP3/M4A）必须交给浏览器整体解码。
 */
import { AudioLensError } from "../errors";
import type { AudioSource, AudioSourceMeta, BlobRangeSource } from "./AudioSource";
import { readBlobBytes } from "./blob-bytes";
import { decodeWavFrames, frameBytesOf, type WavHeader } from "./wav";

/** 默认块采样数（2 秒 @48kHz）。 */
export const DEFAULT_STREAM_BLOCK_SAMPLES = 96000;

/** 流式来源选项。 */
export interface StreamingSourceOptions {
  /** 每块采样数。 */
  readonly blockSamples?: number;
  /** 读取失败时的重试次数。 */
  readonly retries?: number;
}

/**
 * 把 chunk 字节包装为 `dataOffset = 0` 的临时头，复用同一解码实现。
 *
 * @param header 原始头
 * @param byteLength 本次块字节数
 * @returns 临时头
 */
function chunkHeader(header: WavHeader, byteLength: number): WavHeader {
  return { ...header, dataOffset: 0, dataLength: byteLength, availableDataBytes: byteLength };
}

/**
 * WAV 流式音频来源。
 */
export class WavStreamingSource implements AudioSource {
  /** 元信息。 */
  readonly meta: AudioSourceMeta;
  /** 原始文件或 Blob（Worker 重建来源时需要）。 */
  readonly origin: BlobRangeSource;
  /** 解析后的 WAV 头（Worker 重建来源时需要）。 */
  readonly header: WavHeader;
  private readonly frameBytes: number;
  private readonly blockSamples: number;
  private readonly retries: number;
  private cachedStart = -1;
  private cached: Float32Array[] | null = null;
  private disposed = false;

  /**
   * @param blob 文件或 Blob
   * @param header WAV 头
   * @param name 展示名
   * @param options 选项
   */
  constructor(blob: BlobRangeSource, header: WavHeader, name: string, options: StreamingSourceOptions = {}) {
    this.origin = blob;
    this.header = header;
    this.frameBytes = frameBytesOf(header);
    this.blockSamples = Math.max(1024, Math.round(options.blockSamples ?? DEFAULT_STREAM_BLOCK_SAMPLES));
    this.retries = Math.max(0, Math.round(options.retries ?? 1));
    // 头部可能来自 64KB 前缀，availableDataBytes 只是前缀内可用字节；
    // 流式总帧数必须按「声明的 data 长度」与「文件真实大小」取小。
    const readableBytes = Math.max(0, Math.min(header.dataLength, blob.size - header.dataOffset));
    this.meta = {
      sampleRate: header.sampleRate,
      channels: header.channels,
      totalSamples: Math.floor(readableBytes / this.frameBytes),
      name,
    };
  }

  /**
   * 读取区间；内部按块缓存，顺序读取时一次 I/O 覆盖多块。
   *
   * @param startSample 起始采样
   * @param count 采样数
   * @returns 每声道新数组
   * @throws AudioLensError 已释放或读取失败
   */
  async read(startSample: number, count: number): Promise<Float32Array[]> {
    if (this.disposed) {
      throw new AudioLensError("DECODE_FAILED", "音频来源已释放");
    }
    const total = this.meta.totalSamples;
    const start = Math.max(0, Math.min(total, Math.floor(startSample)));
    const length = Math.max(0, Math.min(total - start, Math.floor(count)));
    if (length === 0) {
      return Array.from({ length: this.meta.channels }, () => new Float32Array(0));
    }
    const blockStart = Math.floor(start / this.blockSamples) * this.blockSamples;
    if (this.cachedStart !== blockStart || !this.cached) {
      this.cached = await this.loadBlock(blockStart);
      this.cachedStart = blockStart;
    }
    const cached = this.cached;
    const offset = start - blockStart;
    return cached.map((channel) => channel.slice(offset, offset + length));
  }

  /**
   * 读取一个块。
   *
   * @param blockStart 块起始采样
   * @returns 每声道块数据
   * @throws AudioLensError 读取失败
   */
  private async loadBlock(blockStart: number): Promise<Float32Array[]> {
    const frames = Math.min(this.blockSamples, this.meta.totalSamples - blockStart);
    const byteStart = this.header.dataOffset + blockStart * this.frameBytes;
    const byteEnd = byteStart + frames * this.frameBytes;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        const bytes = await readBlobBytes(this.origin.slice(byteStart, byteEnd));
        const decoded = decodeWavFrames(bytes, chunkHeader(this.header, bytes.length), 0, frames);
        return decoded;
      } catch (error) {
        lastError = error;
      }
    }
    throw new AudioLensError("DECODE_FAILED", "读取音频块失败", {
      blockStart,
      reason: lastError instanceof Error ? lastError.message : String(lastError),
    });
  }

  /**
   * 释放缓存。
   */
  dispose(): void {
    this.disposed = true;
    this.cached = null;
    this.cachedStart = -1;
  }
}

/**
 * 创建 WAV 流式来源。
 *
 * @param blob 文件或 Blob
 * @param header WAV 头
 * @param name 展示名
 * @param options 选项
 * @returns 流式来源
 */
export function createWavStreamingSource(
  blob: BlobRangeSource,
  header: WavHeader,
  name: string,
  options: StreamingSourceOptions = {},
): WavStreamingSource {
  return new WavStreamingSource(blob, header, name, options);
}
