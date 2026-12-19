/**
 * 波形峰值金字塔：多级分辨率 min/max/RMS 缓存。
 *
 * 流式构建：逐块累计最细层，再逐层聚合；不保留原始声道引用，
 * 处理完成后原声数组可被 GC 回收。
 */

/** 单级峰值缓存。 */
export interface PeakLevel {
  /** 每块采样数。 */
  readonly blockSize: number;
  /** 每声道最小值。 */
  readonly min: readonly Float32Array[];
  /** 每声道最大值。 */
  readonly max: readonly Float32Array[];
  /** 每声道 RMS。 */
  readonly rms: readonly Float32Array[];
}

/** 峰值金字塔。 */
export interface PeakPyramid {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 每声道采样数。 */
  readonly length: number;
  /** 声道数。 */
  readonly channelCount: number;
  /** 最大绝对峰值。 */
  readonly maxAbs: number;
  /** 多级缓存，index 0 为最细。 */
  readonly levels: readonly PeakLevel[];
}

/** 峰值列。 */
export interface PeakColumns {
  /** 每列最小值。 */
  readonly min: readonly number[];
  /** 每列最大值。 */
  readonly max: readonly number[];
  /** 每列 RMS。 */
  readonly rms: readonly number[];
}

/** 最细块大小。 */
export const BASE_BLOCK_SIZE = 256;

/** 最大级数。 */
const MAX_LEVELS = 16;

/** 流式峰值构建器。 */
export class StreamingPeakBuilder {
  private readonly channelCount: number;
  private readonly totalSamples: number;
  private readonly blockSize: number;
  private readonly blockCount: number;
  private readonly levelMin: Float32Array[];
  private readonly levelMax: Float32Array[];
  private readonly levelRms: Float32Array[];
  private readonly carry: Float32Array[];
  private readonly carryBlocks: number[];
  private maxAbs = 0;
  private pushed = 0;
  private finished = false;

  /**
   * @param channelCount 声道数
   * @param totalSamples 每声道总采样数
   * @param baseBlock 最细块大小
   */
  constructor(channelCount: number, totalSamples: number, baseBlock = BASE_BLOCK_SIZE) {
    this.channelCount = Math.max(0, Math.round(channelCount));
    this.totalSamples = Math.max(0, Math.round(totalSamples));
    this.blockSize = Math.max(1, Math.floor(baseBlock));
    this.blockCount = Math.ceil(this.totalSamples / this.blockSize);
    this.levelMin = Array.from({ length: this.channelCount }, () => new Float32Array(this.blockCount));
    this.levelMax = Array.from({ length: this.channelCount }, () => new Float32Array(this.blockCount));
    this.levelRms = Array.from({ length: this.channelCount }, () => new Float32Array(this.blockCount));
    this.carry = Array.from({ length: this.channelCount }, () => new Float32Array(0));
    this.carryBlocks = new Array<number>(this.channelCount).fill(0);
  }

  /**
   * 推入一块（可多次）。
   *
   * @param channels 每声道采样
   */
  push(channels: readonly Float32Array[]): void {
    if (this.finished) {
      return;
    }
    for (let c = 0; c < this.channelCount; c += 1) {
      const channel = channels[c];
      if (!channel) {
        continue;
      }
      const carry = this.carry[c] ?? new Float32Array(0);
      const merged = new Float32Array(carry.length + channel.length);
      merged.set(carry, 0);
      merged.set(channel, carry.length);
      let block = this.carryBlocks[c] ?? 0;
      let offset = 0;
      while (offset + this.blockSize <= merged.length && block < this.blockCount) {
        let low = Number.POSITIVE_INFINITY;
        let high = Number.NEGATIVE_INFINITY;
        let sumSquares = 0;
        for (let i = 0; i < this.blockSize; i += 1) {
          const value = merged[offset + i] ?? 0;
          if (value < low) {
            low = value;
          }
          if (value > high) {
            high = value;
          }
          sumSquares += value * value;
          const absolute = Math.abs(value);
          if (absolute > this.maxAbs) {
            this.maxAbs = absolute;
          }
        }
        (this.levelMin[c] as Float32Array)[block] = Number.isFinite(low) ? low : 0;
        (this.levelMax[c] as Float32Array)[block] = Number.isFinite(high) ? high : 0;
        (this.levelRms[c] as Float32Array)[block] = Math.sqrt(sumSquares / this.blockSize);
        block += 1;
        offset += this.blockSize;
      }
      this.carryBlocks[c] = block;
      this.carry[c] = merged.slice(offset);
    }
    this.pushed += channels[0]?.length ?? 0;
  }

  /**
   * 结束并构建多级缓存。
   *
   * @param sampleRate 采样率
   * @returns 峰值金字塔
   */
  finish(sampleRate: number): PeakPyramid {
    this.finished = true;
    // 尾部（不足一块）按实际样本数补齐。
    for (let c = 0; c < this.channelCount; c += 1) {
      const carry = this.carry[c] ?? new Float32Array(0);
      const block = this.carryBlocks[c] ?? 0;
      if (carry.length > 0 && block < this.blockCount) {
        let low = Number.POSITIVE_INFINITY;
        let high = Number.NEGATIVE_INFINITY;
        let sumSquares = 0;
        for (const value of carry) {
          if (value < low) {
            low = value;
          }
          if (value > high) {
            high = value;
          }
          sumSquares += value * value;
          const absolute = Math.abs(value);
          if (absolute > this.maxAbs) {
            this.maxAbs = absolute;
          }
        }
        (this.levelMin[c] as Float32Array)[block] = Number.isFinite(low) ? low : 0;
        (this.levelMax[c] as Float32Array)[block] = Number.isFinite(high) ? high : 0;
        (this.levelRms[c] as Float32Array)[block] = Math.sqrt(sumSquares / carry.length);
      }
      this.carry[c] = new Float32Array(0);
      this.carryBlocks[c] = Math.min(this.blockCount, (this.carryBlocks[c] ?? 0) + (carry.length > 0 ? 1 : 0));
    }
    if (this.channelCount === 0 || this.totalSamples === 0) {
      return { sampleRate, length: 0, channelCount: this.channelCount, maxAbs: 0, levels: [] };
    }
    const zeroLevel: PeakLevel = {
      blockSize: this.blockSize,
      min: this.levelMin,
      max: this.levelMax,
      rms: this.levelRms,
    };
    const levels: PeakLevel[] = [zeroLevel];
    let current: PeakLevel = zeroLevel;
    let currentCount = this.blockCount;
    for (let index = 1; index < MAX_LEVELS && currentCount > 1; index += 1) {
      const nextCount = Math.ceil(currentCount / 2);
      const nextMin: Float32Array[] = [];
      const nextMax: Float32Array[] = [];
      const nextRms: Float32Array[] = [];
      for (let channel = 0; channel < this.channelCount; channel += 1) {
        const prevMin = current.min[channel] ?? new Float32Array(0);
        const prevMax = current.max[channel] ?? new Float32Array(0);
        const prevRms = current.rms[channel] ?? new Float32Array(0);
        const min = new Float32Array(nextCount);
        const max = new Float32Array(nextCount);
        const rms = new Float32Array(nextCount);
        for (let block = 0; block < nextCount; block += 1) {
          const a = block * 2;
          const b = a + 1;
          const aMin = prevMin[a] ?? 0;
          const bMin = b < currentCount ? (prevMin[b] ?? 0) : aMin;
          const aMax = prevMax[a] ?? 0;
          const bMax = b < currentCount ? (prevMax[b] ?? 0) : aMax;
          const aRms = prevRms[a] ?? 0;
          const bRms = b < currentCount ? (prevRms[b] ?? 0) : aRms;
          min[block] = Math.min(aMin, bMin);
          max[block] = Math.max(aMax, bMax);
          rms[block] = Math.sqrt((aRms * aRms + bRms * bRms) / 2);
        }
        nextMin.push(min);
        nextMax.push(max);
        nextRms.push(rms);
      }
      const level: PeakLevel = {
        blockSize: current.blockSize * 2,
        min: nextMin,
        max: nextMax,
        rms: nextRms,
      };
      levels.push(level);
      current = level;
      currentCount = nextCount;
    }
    return {
      sampleRate,
      length: this.totalSamples,
      channelCount: this.channelCount,
      maxAbs: this.maxAbs,
      levels,
    };
  }

  /** 已推入采样数。 */
  get processed(): number {
    return this.pushed;
  }
}

/**
 * 构建峰值金字塔（整段输入时等价于流式构建）。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param baseBlock 最细块大小
 * @returns 金字塔
 */
export function computePeakPyramid(
  channels: readonly Float32Array[],
  sampleRate: number,
  baseBlock = BASE_BLOCK_SIZE,
): PeakPyramid {
  const length = channels[0]?.length ?? 0;
  if (channels.length === 0 || length === 0) {
    return { sampleRate, length: 0, channelCount: channels.length, maxAbs: 0, levels: [] };
  }
  const builder = new StreamingPeakBuilder(channels.length, length, baseBlock);
  builder.push(channels);
  return builder.finish(sampleRate);
}

/**
 * 选择最合适的缓存级别。
 *
 * @param pyramid 金字塔
 * @param samplesPerPixel 每像素采样数
 * @returns 级别索引
 */
export function selectPeakLevel(pyramid: PeakPyramid, samplesPerPixel: number): number {
  if (pyramid.levels.length === 0) {
    return 0;
  }
  let selected = 0;
  for (let index = 0; index < pyramid.levels.length; index += 1) {
    const level = pyramid.levels[index];
    if (level && level.blockSize <= samplesPerPixel) {
      selected = index;
    }
  }
  return selected;
}

/**
 * 读取视口峰值列。
 *
 * @param pyramid 金字塔
 * @param channelIndex 声道
 * @param startSample 起点
 * @param endSample 终点
 * @param columns 列数
 * @param source 可选原始声道（高倍缩放时精确读取；不常驻金字塔）
 * @returns 峰值列
 */
export function readPeakColumns(
  pyramid: PeakPyramid,
  channelIndex: number,
  startSample: number,
  endSample: number,
  columns: number,
  source?: readonly Float32Array[],
): PeakColumns {
  const count = Math.max(1, Math.floor(columns));
  const min: number[] = new Array(count).fill(0);
  const max: number[] = new Array(count).fill(0);
  const rms: number[] = new Array(count).fill(0);
  if (pyramid.channelCount === 0 || pyramid.length === 0) {
    return { min, max, rms };
  }
  const channel = Math.max(0, Math.min(pyramid.channelCount - 1, Math.floor(channelIndex)));
  const start = Math.max(0, Math.min(pyramid.length, Math.round(startSample)));
  const end = Math.max(start, Math.min(pyramid.length, Math.round(endSample)));
  const span = end - start;
  if (span <= 0) {
    return { min, max, rms };
  }
  const samplesPerColumn = span / count;
  const levelIndex = selectPeakLevel(pyramid, samplesPerColumn);
  const level = pyramid.levels[levelIndex];
  if (!level || samplesPerColumn < level.blockSize * 0.75) {
    const samples = source?.[channel];
    if (samples) {
      for (let column = 0; column < count; column += 1) {
        const from = Math.floor(start + column * samplesPerColumn);
        const to = Math.max(from + 1, Math.min(end, Math.floor(start + (column + 1) * samplesPerColumn)));
        let low = Number.POSITIVE_INFINITY;
        let high = Number.NEGATIVE_INFINITY;
        let sumSquares = 0;
        for (let i = from; i < to; i += 1) {
          const value = samples[i] ?? 0;
          if (value < low) {
            low = value;
          }
          if (value > high) {
            high = value;
          }
          sumSquares += value * value;
        }
        min[column] = Number.isFinite(low) ? low : 0;
        max[column] = Number.isFinite(high) ? high : 0;
        rms[column] = Math.sqrt(sumSquares / Math.max(1, to - from));
      }
      return { min, max, rms };
    }
  }
  if (!level) {
    return { min, max, rms };
  }
  const levelMin = level.min[channel] ?? new Float32Array(0);
  const levelMax = level.max[channel] ?? new Float32Array(0);
  const levelRms = level.rms[channel] ?? new Float32Array(0);
  const blockSize = level.blockSize;
  const blockCount = levelMin.length;
  for (let column = 0; column < count; column += 1) {
    const from = start + column * samplesPerColumn;
    const to = Math.min(end, start + (column + 1) * samplesPerColumn);
    const firstBlock = Math.max(0, Math.floor(from / blockSize));
    const lastBlock = Math.min(blockCount - 1, Math.max(firstBlock, Math.floor((to - 1) / blockSize)));
    let low = Number.POSITIVE_INFINITY;
    let high = Number.NEGATIVE_INFINITY;
    let sumSquares = 0;
    let blocks = 0;
    for (let block = firstBlock; block <= lastBlock; block += 1) {
      low = Math.min(low, levelMin[block] ?? 0);
      high = Math.max(high, levelMax[block] ?? 0);
      const value = levelRms[block] ?? 0;
      sumSquares += value * value;
      blocks += 1;
    }
    min[column] = Number.isFinite(low) ? low : 0;
    max[column] = Number.isFinite(high) ? high : 0;
    rms[column] = blocks > 0 ? Math.sqrt(sumSquares / blocks) : 0;
  }
  return { min, max, rms };
}

/**
 * 计算区间峰值 dBFS。
 *
 * @param channels 声道
 * @param startSample 起点
 * @param endSample 终点
 * @returns 峰值 dBFS；静音返回 -120
 */
export function peakDbInRange(channels: readonly Float32Array[], startSample: number, endSample: number): number {
  let peak = 0;
  for (const samples of channels) {
    const start = Math.max(0, Math.floor(startSample));
    const end = Math.min(samples.length, Math.ceil(endSample));
    for (let i = start; i < end; i += 1) {
      const abs = Math.abs(samples[i] ?? 0);
      if (abs > peak) {
        peak = abs;
      }
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -120;
}
