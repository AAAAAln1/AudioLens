/**
 * 频域阶段共享：帧参数、滚动 OLA 缓冲与声道合并工具。
 */
import { fftRealInto, filterFrame } from "../../dsp/fft";

/** 帧长与步长（与整段一致）。 */
export const FRAME = 2048;
export const HOP = 512;

/** 独占的单帧工作区。恢复结果由 OLA 立即累加，不跨帧持有。 */
export class SpectralFrame {
  readonly mix = new Float64Array(FRAME);
  readonly real = new Float64Array(FRAME);
  readonly imag = new Float64Array(FRAME);
  readonly gains = new Float64Array(FRAME / 2 + 1);
  private readonly restored: Float64Array[] = [];

  analyze(buffer: Float32Array[], start: number, window: Float64Array, channels: number): void {
    this.mix.fill(0);
    for (let c = 0; c < channels; c += 1) {
      const channel = buffer[c];
      if (!channel) continue;
      for (let i = 0; i < FRAME; i += 1) {
        this.mix[i] = this.mix[i]! + ((channel[start + i] ?? 0) / channels) * window[i]!;
      }
    }
    fftRealInto(this.mix, this.real, this.imag);
  }

  restore(buffer: Float32Array[], start: number, window: Float64Array): Float64Array[] {
    for (let c = 0; c < buffer.length; c += 1) {
      const channel = buffer[c]!;
      const frame = (this.restored[c] ??= new Float64Array(FRAME));
      for (let i = 0; i < FRAME; i += 1) frame[i] = window[i]! * (channel[start + i] ?? 0);
      filterFrame(frame, this.imag, this.gains);
    }
    this.restored.length = buffer.length;
    return this.restored;
  }
}

/** 滚动 OLA 缓冲。 */
export class OlaBuffer {
  private readonly channels: number;
  private readonly length: number;
  private readonly acc: Float64Array[];
  private readonly norm: Float64Array;
  private base = 0;
  private emitted = 0;
  private readonly totalLength: number;

  /**
   * @param channels 声道数
   * @param totalLength 总采样数
   */
  constructor(channels: number, totalLength: number) {
    this.channels = channels;
    this.totalLength = totalLength;
    this.length = FRAME + HOP * 2;
    this.acc = Array.from({ length: channels }, () => new Float64Array(this.length));
    this.norm = new Float64Array(this.length);
  }

  /**
   * 叠加一帧。
   *
   * @param start 帧起始绝对位置
   * @param restored 时域帧
   * @param window 窗
   */
  add(
    start: number,
    restored: Float32Array | Float64Array | Float64Array[],
    window: Float32Array | Float64Array,
  ): void {
    const offset = start - this.base;
    const length = Array.isArray(restored) ? (restored[0]?.length ?? 0) : restored.length;
    for (let i = 0; i < length; i += 1) {
      const position = offset + i;
      if (position < 0 || position >= this.length) {
        continue;
      }
      const windowValue = window[i] ?? 0;
      for (let c = 0; c < this.channels; c += 1) {
        const target = this.acc[c];
        if (target) {
          const sample = Array.isArray(restored) ? restored[c]?.[i] : restored[i];
          target[position] = (target[position] ?? 0) + (sample ?? 0) * windowValue;
        }
      }
      this.norm[position] = (this.norm[position] ?? 0) + windowValue * windowValue;
    }
  }

  /**
   * 输出到指定绝对位置。
   *
   * @param upTo 不含上界
   * @param normalize 是否按窗能量归一
   * @returns 已确定的样本
   */
  emit(upTo: number, normalize = true, dry?: Float32Array[], dryStart = 0): Float32Array[] {
    const target = Math.min(this.totalLength, upTo);
    const count = Math.max(0, target - this.emitted);
    const output = Array.from({ length: this.channels }, () => new Float32Array(count));
    for (let i = 0; i < count; i += 1) {
      const position = this.emitted + i - this.base;
      const denominator = position >= 0 && position < this.length ? (this.norm[position] ?? 0) : 0;
      for (let c = 0; c < this.channels; c += 1) {
        const value = position >= 0 && position < this.length ? (this.acc[c]?.[position] ?? 0) : 0;
        const wet = normalize ? (denominator > 1e-6 ? value / denominator : 0) : value;
        // 首尾窗口覆盖不足时交叉淡化回原声，避免除小数放大噪声或截掉尾音。
        const original = dry?.[c]?.[this.emitted + i - dryStart];
        const blend = Math.min(1, denominator * 4);
        output[c]![i] = original === undefined ? wet : original + blend * (wet - original);
      }
    }
    this.emitted = target;
    return output;
  }

  /**
   * 丢弃已输出区域，按需滚动缓冲。
   *
   * @param nextStart 下一帧起始绝对位置
   */
  compact(nextStart: number): void {
    const keepFrom = Math.max(this.base, this.emitted - HOP, nextStart - HOP);
    const drop = keepFrom - this.base;
    if (drop <= 0) {
      return;
    }
    if (drop >= this.length) {
      for (const channel of this.acc) {
        channel.fill(0);
      }
      this.norm.fill(0);
      this.base += this.length;
      return;
    }
    for (const channel of this.acc) {
      channel.copyWithin(0, drop);
      channel.fill(0, this.length - drop);
    }
    this.norm.copyWithin(0, drop);
    this.norm.fill(0, this.length - drop);
    this.base += drop;
  }

  /** 已输出位置。 */
  get position(): number {
    return this.emitted;
  }
}

/**
 * 混合为单声道。
 *
 * @param channels 声道
 * @returns 单声道
 */
export function mixMono(channels: readonly Float32Array[]): Float32Array {
  const length = channels[0]?.length ?? 0;
  if (channels.length === 1) {
    return channels[0] ?? new Float32Array(0);
  }
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (const channel of channels) {
      sum += channel[i] ?? 0;
    }
    mono[i] = sum / Math.max(1, channels.length);
  }
  return mono;
}

/**
 * 合并声道缓冲。
 *
 * @param pending 现有缓冲
 * @param incoming 新数据
 * @returns 合并结果
 */
export function mergeChannels(pending: Float32Array[], incoming: Float32Array[]): Float32Array[] {
  return incoming.map((channel, index) => {
    const previous = pending[index];
    if (!previous || previous.length === 0) {
      return channel.slice();
    }
    const merged = new Float32Array(previous.length + channel.length);
    merged.set(previous, 0);
    merged.set(channel, previous.length);
    return merged;
  });
}

/**
 * 读取声道数组数据。
 *
 * @param raw 原始值
 * @returns 声道数组
 */
export function readChannels(raw: unknown[]): Float32Array[] {
  return raw.map((entry) => (entry instanceof Float32Array ? entry : Float32Array.from((entry as number[]) ?? [])));
}

/**
 * 合并多次输出。
 *
 * @param parts 分段输出
 * @param channels 声道数
 * @returns 合并结果
 */
export function mergeOutput(parts: Float32Array[][], channels: number): Float32Array[] {
  if (parts.length === 0) {
    return emptyChannels(channels);
  }
  if (parts.length === 1) {
    return parts[0] ?? emptyChannels(channels);
  }
  const lengths = parts.map((part) => part[0]?.length ?? 0);
  return Array.from({ length: channels }, (_, c) => {
    const total = lengths.reduce((sum, value) => sum + value, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const part of parts) {
      const channel = part[c];
      if (channel) {
        merged.set(channel, offset);
        offset += channel.length;
      }
    }
    return merged;
  });
}

/**
 * 生成空声道。
 *
 * @param channels 声道数
 * @returns 空声道
 */
export function emptyChannels(channels: number): Float32Array[] {
  return Array.from({ length: channels }, () => new Float32Array(0));
}
