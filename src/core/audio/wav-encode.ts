/**
 * WAV 编码：16/24-bit PCM 与 32-bit float，单声道与双声道。
 */
import { AudioLensError } from "../errors";

/** 编码选项。 */
export interface WavEncodeOptions {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 位深：16（PCM）、24（PCM）、32（float）。 */
  readonly bitDepth: 16 | 24 | 32;
  /** 抖动：仅 16-bit 有效，默认 none。 */
  readonly dither?: "none" | "tpdf";
}

function clampSample(raw: number): number {
  return Math.max(-1, Math.min(1, raw));
}

function writePcm24(view: DataView, offset: number, raw: number): void {
  const value = Math.max(-8388608, Math.min(8388607, Math.round(clampSample(raw) * 8388608)));
  view.setUint16(offset, value, true);
  view.setUint8(offset + 2, value >> 16);
}

function quantize16(raw: number, dither: boolean): number {
  const noise = dither ? (Math.random() + Math.random() - 1) / 32768 : 0;
  return Math.max(-32768, Math.min(32767, Math.round((clampSample(raw) + noise) * 32768)));
}

/**
 * 编码 WAV。
 *
 * @param channels 每声道采样
 * @param options 编码选项
 * @returns 文件字节
 * @throws AudioLensError 参数非法
 */
export function encodeWav(channels: readonly Float32Array[], options: WavEncodeOptions): Uint8Array<ArrayBuffer> {
  if (channels.length !== 1 && channels.length !== 2) {
    throw new AudioLensError("EXPORT_FAILED", `仅支持 1–2 声道，实际 ${channels.length}`);
  }
  if (!(options.sampleRate > 0)) {
    throw new AudioLensError("EXPORT_FAILED", "采样率非法");
  }
  const first = channels[0];
  if (!first) {
    throw new AudioLensError("EXPORT_FAILED", "缺少声道数据");
  }
  const frameCount = first.length;
  for (const channel of channels) {
    if (channel.length !== frameCount) {
      throw new AudioLensError("EXPORT_FAILED", "声道长度不一致");
    }
  }
  const bytesPerSample = options.bitDepth / 8;
  const channelCount = channels.length;
  const dataLength = frameCount * channelCount * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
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
  view.setUint16(20, options.bitDepth === 32 ? 3 : 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, options.sampleRate, true);
  view.setUint32(28, options.sampleRate * channelCount * bytesPerSample, true);
  view.setUint16(32, channelCount * bytesPerSample, true);
  view.setUint16(34, options.bitDepth, true);
  writeAscii(36, "data");
  view.setUint32(40, dataLength, true);

  const second = channels[1];
  let offset = 44;
  const stride = bytesPerSample * channelCount;
  // 按帧交错写入，保持 TPDF 随机数的左右声道消耗顺序。
  if (options.bitDepth === 32) {
    for (let i = 0; i < frameCount; i += 1, offset += stride) {
      view.setFloat32(offset, clampSample(first[i]!), true);
      if (second) view.setFloat32(offset + 4, clampSample(second[i]!), true);
    }
  } else if (options.bitDepth === 16) {
    const dither = options.dither === "tpdf";
    for (let i = 0; i < frameCount; i += 1, offset += stride) {
      view.setInt16(offset, quantize16(first[i]!, dither), true);
      if (second) view.setInt16(offset + 2, quantize16(second[i]!, dither), true);
    }
  } else {
    for (let i = 0; i < frameCount; i += 1, offset += stride) {
      writePcm24(view, offset, first[i]!);
      if (second) writePcm24(view, offset + 3, second[i]!);
    }
  }
  return new Uint8Array(buffer);
}
