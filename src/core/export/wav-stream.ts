/**
 * 流式 WAV 写出：先写 44 字节头（长度占位），每块编码后追加，结束后回填长度。
 *
 * 位深语义与 `encodeWav` 完全一致：16-bit PCM + TPDF 抖动、24-bit PCM、32-bit float。
 */
import { AudioLensError } from "../errors";

/** 写出选项。 */
export interface WavStreamOptions {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 位深。 */
  readonly bitDepth: 16 | 24 | 32;
  /** 声道数（1–2）。 */
  readonly channels: number;
  /** 抖动：仅 16-bit 有效。 */
  readonly dither?: "none" | "tpdf";
}

/** 流式 WAV 编码器。 */
export class WavStreamWriter {
  private readonly options: WavStreamOptions;
  private readonly parts: Uint8Array[] = [];
  private header: Uint8Array;
  private dataBytes = 0;
  private finished = false;

  /**
   * @param options 写出选项
   * @throws AudioLensError 参数非法
   */
  constructor(options: WavStreamOptions) {
    if (options.channels < 1 || options.channels > 2) {
      throw new AudioLensError("EXPORT_FAILED", `仅支持 1–2 声道，实际 ${options.channels}`);
    }
    if (!(options.sampleRate > 0)) {
      throw new AudioLensError("EXPORT_FAILED", "采样率非法");
    }
    this.options = options;
    this.header = this.buildHeader(0);
    this.parts.push(this.header);
  }

  /** 已编码的数据字节数。 */
  get bytesWritten(): number {
    return this.dataBytes;
  }

  /**
   * 追加一块音频。
   *
   * @param channels 每声道采样（等长）
   * @throws AudioLensError 已结束或长度不一致
   */
  write(channels: readonly Float32Array[]): void {
    if (this.finished) {
      throw new AudioLensError("EXPORT_FAILED", "WAV 流已结束");
    }
    const first = channels[0];
    if (!first) {
      return;
    }
    const length = first.length;
    for (const channel of channels) {
      if (channel.length !== length) {
        throw new AudioLensError("EXPORT_FAILED", "声道长度不一致");
      }
    }
    if (length === 0) {
      return;
    }
    const channelCount = Math.min(this.options.channels, channels.length);
    const bytesPerSample = this.options.bitDepth / 8;
    const buffer = new ArrayBuffer(length * channelCount * bytesPerSample);
    const view = new DataView(buffer);
    const dither = this.options.dither ?? "none";
    let offset = 0;
    for (let frame = 0; frame < length; frame += 1) {
      for (let c = 0; c < channelCount; c += 1) {
        const raw = channels[c]?.[frame] ?? 0;
        const clamped = Math.max(-1, Math.min(1, raw));
        if (this.options.bitDepth === 32) {
          view.setFloat32(offset, clamped, true);
        } else if (this.options.bitDepth === 16) {
          const noise = dither === "tpdf" ? (Math.random() + Math.random() - 1) / 32768 : 0;
          const value = Math.max(-32768, Math.min(32767, Math.round((clamped + noise) * 32768)));
          view.setInt16(offset, value, true);
        } else {
          const value = Math.max(-8388608, Math.min(8388607, Math.round(clamped * 8388608)));
          view.setUint8(offset, value & 0xff);
          view.setUint8(offset + 1, (value >> 8) & 0xff);
          view.setUint8(offset + 2, (value >> 16) & 0xff);
        }
        offset += bytesPerSample;
      }
    }
    this.parts.push(new Uint8Array(buffer));
    this.dataBytes += buffer.byteLength;
  }

  /**
   * 结束并回填长度。
   *
   * @returns 全部字节块（可直接构造 Blob）
   */
  finish(): Uint8Array[] {
    if (!this.finished) {
      this.header = this.buildHeader(this.dataBytes);
      this.parts[0] = this.header;
      this.finished = true;
    }
    return this.parts;
  }

  /**
   * 构造 44 字节头。
   *
   * @param dataLength 数据字节数
   * @returns 头
   */
  private buildHeader(dataLength: number): Uint8Array {
    const buffer = new ArrayBuffer(44);
    const view = new DataView(buffer);
    const channelCount = this.options.channels;
    const bytesPerSample = this.options.bitDepth / 8;
    const writeAscii = (offset: number, text: string): void => {
      for (let i = 0; i < text.length; i += 1) {
        view.setUint8(offset + i, text.charCodeAt(i));
      }
    };
    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, this.options.bitDepth === 32 ? 3 : 1, true);
    view.setUint16(22, channelCount, true);
    view.setUint32(24, this.options.sampleRate, true);
    view.setUint32(28, this.options.sampleRate * channelCount * bytesPerSample, true);
    view.setUint16(32, channelCount * bytesPerSample, true);
    view.setUint16(34, this.options.bitDepth, true);
    writeAscii(36, "data");
    view.setUint32(40, dataLength, true);
    return new Uint8Array(buffer);
  }
}

/**
 * 构造 Blob。
 *
 * @param parts 字节块
 * @returns Blob
 */
export function partsToBlob(parts: readonly Uint8Array[]): Blob {
  return new Blob(parts as Uint8Array[], { type: "audio/wav" });
}
