/**
 * WAV 编解码：16/24/32-bit PCM、32-bit float 与 WAVE_FORMAT_EXTENSIBLE；单声道与双声道。
 */
import { AudioLensError } from "../errors";

/** WAV 文件头信息。 */
export interface WavHeader {
  /** 音频格式：1 = PCM，3 = IEEE float（EXTENSIBLE 会映射到此字段）。 */
  readonly audioFormat: number;
  /** 声道数。 */
  readonly channels: number;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 位深。 */
  readonly bitsPerSample: number;
  /** data 块起始偏移。 */
  readonly dataOffset: number;
  /** data 块声明字节数（可能大于实际可读字节数）。 */
  readonly dataLength: number;
  /** data 块实际可用字节数（按传入缓冲区裁剪）。 */
  readonly availableDataBytes: number;
}

/** 头部探测结果。 */
export interface WavProbe {
  /** 解析出的头信息；需要更多字节或出错时为 null。 */
  readonly header: WavHeader | null;
  /** 是否只是字节不足，需要继续读取。 */
  readonly needsMoreBytes: boolean;
  /** 格式错误。 */
  readonly error: AudioLensError | null;
}

/** 解码后的 WAV 数据。 */
export interface WavData {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channels: number;
  /** 每声道采样。 */
  readonly samples: Float32Array[];
}

/**
 * 读取 4 字节 ASCII。
 *
 * @param view 视图
 * @param offset 偏移
 * @returns ASCII 字符串
 */
function readAscii(view: DataView, offset: number): string {
  let text = "";
  for (let i = 0; i < 4; i += 1) {
    text += String.fromCharCode(view.getUint8(offset + i));
  }
  return text;
}

/** EXTENSIBLE 子格式 GUID 尾部（Data2/Data3/Data4）。 */
const EXTENSIBLE_TAIL = [0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71] as const;

/**
 * 解析 WAVE_FORMAT_EXTENSIBLE 的子格式 GUID。
 *
 * @param view 视图
 * @param offset GUID 起始偏移
 * @returns 1（PCM）或 3（IEEE float）
 * @throws AudioLensError 未知子格式
 */
function readExtensibleFormat(view: DataView, offset: number): 1 | 3 {
  const data1 = view.getUint32(offset, true);
  const data2 = view.getUint16(offset + 4, true);
  const data3 = view.getUint16(offset + 6, true);
  for (let i = 0; i < EXTENSIBLE_TAIL.length; i += 1) {
    if (view.getUint8(offset + 8 + i) !== EXTENSIBLE_TAIL[i]) {
      throw new AudioLensError("DECODE_FAILED", "未知的 EXTENSIBLE 子格式 GUID");
    }
  }
  if (data2 !== 0 || data3 !== 0x0010) {
    throw new AudioLensError("DECODE_FAILED", "未知的 EXTENSIBLE 子格式 GUID");
  }
  if (data1 === 1 || data1 === 3) {
    return data1;
  }
  throw new AudioLensError("DECODE_FAILED", `不支持的 EXTENSIBLE 子格式：${data1}`);
}

/**
 * 解析 WAV 文件头。
 *
 * @param bytes 文件字节（可以是包含完整头部的前缀）
 * @returns 头信息
 * @throws AudioLensError 格式非法或头部不完整
 */
export function readWavHeader(bytes: Uint8Array): WavHeader {
  if (bytes.length < 12) {
    throw new AudioLensError("DECODE_FAILED", "WAV 文件过短");
  }
  const probe = probeWavHeader(bytes);
  if (probe.error) {
    throw probe.error;
  }
  if (probe.needsMoreBytes || !probe.header) {
    throw new AudioLensError("DECODE_FAILED", "缺少 fmt 或 data 块");
  }
  return probe.header;
}

/**
 * 探测 WAV 头部；字节不足时返回 `needsMoreBytes`，由调用方追加读取。
 *
 * @param bytes 文件字节或前缀
 * @param options 选项：`complete` 表示 bytes 已是完整文件（默认）
 * @returns 探测结果
 */
export function probeWavHeader(bytes: Uint8Array, options: { readonly complete?: boolean } = {}): WavProbe {
  const complete = options.complete ?? true;
  try {
    return { header: parseWavHeader(bytes), needsMoreBytes: false, error: null };
  } catch (error) {
    if (error instanceof AudioLensError) {
      if (error.code === "DECODE_FAILED" && error.details?.incomplete === true) {
        if (complete) {
          return {
            header: null,
            needsMoreBytes: false,
            error: new AudioLensError("DECODE_FAILED", "缺少 fmt 或 data 块"),
          };
        }
        return { header: null, needsMoreBytes: true, error: null };
      }
      return { header: null, needsMoreBytes: false, error };
    }
    return {
      header: null,
      needsMoreBytes: false,
      error: new AudioLensError("DECODE_FAILED", error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * 标记头部不完整，供探测层转换为 `needsMoreBytes`。
 *
 * @param message 说明
 * @throws AudioLensError 带 incomplete 标记
 */
function incomplete(message: string): never {
  throw new AudioLensError("DECODE_FAILED", message, { incomplete: true });
}

/**
 * 解析 WAV 头部（内部实现）。
 *
 * @param bytes 文件字节或前缀
 * @returns 头信息
 * @throws AudioLensError 格式非法；字节不足时标记 incomplete
 */
function parseWavHeader(bytes: Uint8Array): WavHeader {
  if (bytes.length < 12) {
    incomplete("WAV 头部不足 12 字节");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(view, 0) !== "RIFF" || readAscii(view, 8) !== "WAVE") {
    throw new AudioLensError("DECODE_FAILED", "缺少 RIFF/WAVE 头");
  }
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;
  let foundFormat = false;
  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (chunkId === "fmt ") {
      if (chunkStart + 16 > bytes.length) {
        incomplete("fmt 块不完整");
      }
      const declaredFormat = view.getUint16(chunkStart, true);
      channels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
      if (declaredFormat === 0xfffe) {
        if (chunkSize < 40) {
          throw new AudioLensError("DECODE_FAILED", "EXTENSIBLE fmt 块不完整");
        }
        if (chunkStart + 40 > bytes.length) {
          incomplete("EXTENSIBLE fmt 块不完整");
        }
        audioFormat = readExtensibleFormat(view, chunkStart + 24);
      } else {
        audioFormat = declaredFormat;
      }
      foundFormat = true;
    } else if (chunkId === "data") {
      dataOffset = chunkStart;
      dataLength = chunkSize;
    }
    const nextOffset = chunkStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) {
      break;
    }
    if (nextOffset > bytes.length) {
      // 后续块（含 data 内容）不在当前前缀内：头部已足够。
      break;
    }
    offset = nextOffset;
  }
  if (!foundFormat) {
    incomplete("尚未读到 fmt 块");
  }
  if (dataOffset < 0) {
    incomplete("尚未读到 data 块");
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new AudioLensError("DECODE_FAILED", `不支持的音频格式：${audioFormat}`);
  }
  if (channels !== 1 && channels !== 2) {
    throw new AudioLensError("DECODE_FAILED", `不支持的声道数：${channels}`);
  }
  if (!(sampleRate > 0)) {
    throw new AudioLensError("DECODE_FAILED", "采样率非法");
  }
  if (audioFormat === 3 && bitsPerSample !== 32) {
    throw new AudioLensError("DECODE_FAILED", `不支持的 float 位深：${bitsPerSample}`);
  }
  if (audioFormat === 1 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) {
    throw new AudioLensError("DECODE_FAILED", `不支持的 PCM 位深：${bitsPerSample}`);
  }
  const availableDataBytes = Math.max(0, Math.min(dataLength, bytes.length - dataOffset));
  return { audioFormat, channels, sampleRate, bitsPerSample, dataOffset, dataLength, availableDataBytes };
}

/** 单帧字节数。 */
export function frameBytesOf(header: WavHeader): number {
  return (header.bitsPerSample / 8) * header.channels;
}

/**
 * 头部声明的总帧数。
 *
 * @param header 头信息
 * @returns 帧数
 */
export function totalFramesOf(header: WavHeader): number {
  return Math.floor(header.dataLength / frameBytesOf(header));
}

/**
 * 头部实际可解码帧数（按可用字节裁剪）。
 *
 * @param header 头信息
 * @returns 帧数
 */
export function availableFramesOf(header: WavHeader): number {
  return Math.floor(header.availableDataBytes / frameBytesOf(header));
}

/**
 * 解码 WAV。
 *
 * @param bytes 文件字节
 * @returns 解码结果
 * @throws AudioLensError 格式非法
 */
export function decodeWav(bytes: Uint8Array): WavData {
  const header = readWavHeader(bytes);
  const samples = decodeWavFrames(bytes, header, 0, availableFramesOf(header));
  return { sampleRate: header.sampleRate, channels: header.channels, samples };
}

/**
 * 按帧区间解码 WAV（流式分块读取的核心）。
 *
 * 16/24/32-bit PCM 与 32-bit float 均按整块类型化视图或批量字节展开读取，
 * 避免逐样本 DataView 调用；未对齐时回退 DataView。
 *
 * @param bytes 包含目标区间的字节
 * @param header 头信息
 * @param startFrame 起始帧
 * @param frameCount 帧数
 * @returns 每声道采样（新数组）
 */
/** 32-bit float 样本可能携带 NaN/Infinity；在解码入口统一拒绝，避免污染后续测量与处理。 */
function ensureFiniteFloat(channels: readonly Float32Array[]): void {
  for (const channel of channels) {
    for (let index = 0; index < channel.length; index += 1) {
      if (!Number.isFinite(channel[index]!)) {
        throw new AudioLensError("DECODE_FAILED", "音频包含 NaN/Infinity 采样");
      }
    }
  }
}

export function decodeWavFrames(
  bytes: Uint8Array,
  header: WavHeader,
  startFrame: number,
  frameCount: number,
): Float32Array[] {
  const channels = header.channels;
  const bytesPerSample = header.bitsPerSample / 8;
  const frameBytes = bytesPerSample * channels;
  const available = availableFramesOf(header);
  const start = Math.max(0, Math.min(available, Math.floor(startFrame)));
  const count = Math.max(0, Math.min(available - start, Math.floor(frameCount)));
  const output: Float32Array[] = [];
  for (let channel = 0; channel < channels; channel += 1) {
    output.push(new Float32Array(count));
  }
  if (count === 0) {
    return output;
  }
  const base = bytes.byteOffset + header.dataOffset + start * frameBytes;
  const isFloat = header.audioFormat === 3;
  if (channels === 1 && isFloat) {
    if (base % 4 === 0) {
      output[0]?.set(new Float32Array(bytes.buffer, base, count));
      ensureFiniteFloat(output);
      return output;
    }
  } else if (isFloat && base % 4 === 0) {
    const source = new Float32Array(bytes.buffer, base, count * channels);
    const left = output[0];
    const right = output[1];
    if (left && right) {
      for (let frame = 0; frame < count; frame += 1) {
        left[frame] = source[frame * 2]!;
        right[frame] = source[frame * 2 + 1]!;
      }
    }
    ensureFiniteFloat(output);
    return output;
  } else if (!isFloat && header.bitsPerSample === 16) {
    if (base % 2 === 0) {
      const source = new Int16Array(bytes.buffer, base, count * channels);
      if (channels === 1) {
        const target = output[0];
        if (target) {
          for (let frame = 0; frame < count; frame += 1) {
            target[frame] = source[frame]! / 32768;
          }
        }
      } else {
        const left = output[0];
        const right = output[1];
        if (left && right) {
          for (let frame = 0; frame < count; frame += 1) {
            left[frame] = source[frame * 2]! / 32768;
            right[frame] = source[frame * 2 + 1]! / 32768;
          }
        }
      }
      return output;
    }
  } else if (!isFloat && header.bitsPerSample === 32) {
    if (base % 4 === 0) {
      const source = new Int32Array(bytes.buffer, base, count * channels);
      if (channels === 1) {
        const target = output[0];
        if (target) {
          for (let frame = 0; frame < count; frame += 1) {
            target[frame] = source[frame]! / 2147483648;
          }
        }
      } else {
        const left = output[0];
        const right = output[1];
        if (left && right) {
          for (let frame = 0; frame < count; frame += 1) {
            left[frame] = source[frame * 2]! / 2147483648;
            right[frame] = source[frame * 2 + 1]! / 2147483648;
          }
        }
      }
      return output;
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isFloat && header.bitsPerSample === 24) {
    // 高字节按有符号数读取，移位时自动符号扩展。
    const left = output[0]!;
    const right = output[1];
    let offset = base;
    for (let frame = 0; frame < count; frame += 1, offset += frameBytes) {
      left[frame] = (view.getUint16(offset, true) | (view.getInt8(offset + 2) << 16)) / 8388608;
      if (right) {
        right[frame] = (view.getUint16(offset + 3, true) | (view.getInt8(offset + 5) << 16)) / 8388608;
      }
    }
    return output;
  }
  let offset = base;
  for (let frame = 0; frame < count; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      let value = 0;
      if (isFloat) {
        value = view.getFloat32(offset, true);
      } else if (header.bitsPerSample === 16) {
        value = view.getInt16(offset, true) / 32768;
      } else {
        value = view.getInt32(offset, true) / 2147483648;
      }
      const target = output[channel];
      if (target) {
        target[frame] = value;
      }
      offset += bytesPerSample;
    }
  }
  if (isFloat) ensureFiniteFloat(output);
  return output;
}

export { encodeWav } from "./wav-encode";
export type { WavEncodeOptions } from "./wav-encode";
