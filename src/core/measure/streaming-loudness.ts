/**
 * 流式响度：与整段 `integratedLufs` / `loudnessRange` 同口径。
 *
 * 内存与音频长度无关：LUFS 以 100ms 小块能量累加，LRA 使用 30 块滑动窗口，
 * 重采样状态与 K 加权 IIR 状态跨块延续。
 */
import { StreamingResampler } from "./streaming-resampler";

const TARGET_SAMPLE_RATE = 48000;
const MINI_SAMPLES = 4800;
const BLOCK_MINI = 4;
const SHORT_TERM_MINI = 30;
const SHORT_TERM_STEP_MINI = 10;
const ABSOLUTE_GATE = -70;
const RELATIVE_GATE = -10;

/** 二阶节系数。 */
interface BiquadStage {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

/** BS.1770-4 高 shelf（48kHz）。 */
const SHELF_STAGE: BiquadStage = {
  b0: 1.53512485958697,
  b1: -2.69169618940638,
  b2: 1.19839281085285,
  a1: -1.69065929318241,
  a2: 0.73248077421585,
};

/** BS.1770-4 高通（48kHz）。 */
const HIGHPASS_STAGE: BiquadStage = {
  b0: 1,
  b1: -2,
  b2: 1,
  a1: -1.99004745483398,
  a2: 0.99007225036621,
};

/**
 * 均方值转 LUFS。
 *
 * @param z 均方值
 * @returns LUFS；z≤0 返回 -Infinity
 */
function loudnessFromMeanSquare(z: number): number {
  if (!(z > 0)) {
    return -Infinity;
  }
  return -0.691 + 10 * Math.log10(z);
}

/**
 * 线性插值分位数。
 *
 * @param sorted 已排序数组
 * @param fraction 分位
 * @returns 分位值
 */
function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  if (sorted.length === 1) {
    return sorted[0] ?? 0;
  }
  const position = fraction * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted[lower] ?? 0;
  const upperValue = sorted[upper] ?? lowerValue;
  return lowerValue + (upperValue - lowerValue) * (position - lower);
}

/** 流式响度累加器（每声道独立重采样）。 */
export class StreamingLoudness {
  private readonly channelCount: number;
  private readonly resamplers: StreamingResampler[];
  private readonly z1Shelf: Float64Array;
  private readonly z2Shelf: Float64Array;
  private readonly z1High: Float64Array;
  private readonly z2High: Float64Array;
  private readonly channelMiniEnergy: number[][];
  private readonly channelMiniSum: number[];
  private readonly channelMiniCount: number[];
  private resampledCount = 0;

  /**
   * @param channels 声道数
   * @param sampleRate 采样率
   */
  constructor(channels: number, sampleRate: number) {
    this.channelCount = Math.max(1, channels);
    this.resamplers =
      sampleRate === TARGET_SAMPLE_RATE
        ? []
        : Array.from({ length: this.channelCount }, () => new StreamingResampler(sampleRate, TARGET_SAMPLE_RATE));
    this.z1Shelf = new Float64Array(this.channelCount);
    this.z2Shelf = new Float64Array(this.channelCount);
    this.z1High = new Float64Array(this.channelCount);
    this.z2High = new Float64Array(this.channelCount);
    this.channelMiniEnergy = Array.from({ length: this.channelCount }, () => []);
    this.channelMiniSum = new Array<number>(this.channelCount).fill(0);
    this.channelMiniCount = new Array<number>(this.channelCount).fill(0);
  }

  /**
   * 推入一块原生采样。
   *
   * @param channels 每声道采样
   */
  push(channels: readonly Float32Array[]): void {
    for (let c = 0; c < this.channelCount; c += 1) {
      const channel = channels[c];
      if (!channel) {
        continue;
      }
      if (this.resamplers.length > 0) {
        const resampler = this.resamplers[c];
        if (resampler) {
          this.consume(resampler.push(channel), c);
        }
      } else {
        this.consume(channel, c);
      }
    }
    if (this.resamplers.length === 0) {
      this.resampledCount += channels[0]?.length ?? 0;
    }
  }

  /**
   * 冲刷重采样尾部。
   */
  finish(): void {
    if (this.resamplers.length === 0) {
      return;
    }
    for (let c = 0; c < this.resamplers.length; c += 1) {
      const resampler = this.resamplers[c];
      if (resampler) {
        this.consume(resampler.finish(), c);
      }
    }
    // 整段实现取各声道重采样后的最短长度。
    this.resampledCount = Math.min(...this.resamplers.map((resampler) => resampler.outputLength));
  }

  /**
   * 消费单声道 48kHz 采样（K 加权 + 小块能量）。
   *
   * @param samples 采样
   * @param channel 声道索引
   */
  private consume(samples: Float32Array, channel: number): void {
    let z1S = this.z1Shelf[channel] ?? 0;
    let z2S = this.z2Shelf[channel] ?? 0;
    let z1H = this.z1High[channel] ?? 0;
    let z2H = this.z2High[channel] ?? 0;
    let sum = this.channelMiniSum[channel] ?? 0;
    let count = this.channelMiniCount[channel] ?? 0;
    const minis = this.channelMiniEnergy[channel] ?? [];
    for (let i = 0; i < samples.length; i += 1) {
      const x = samples[i] ?? 0;
      const yS = SHELF_STAGE.b0 * x + z1S;
      z1S = SHELF_STAGE.b1 * x - SHELF_STAGE.a1 * yS + z2S;
      z2S = SHELF_STAGE.b2 * x - SHELF_STAGE.a2 * yS;
      const yH = HIGHPASS_STAGE.b0 * yS + z1H;
      z1H = HIGHPASS_STAGE.b1 * yS - HIGHPASS_STAGE.a1 * yH + z2H;
      z2H = HIGHPASS_STAGE.b2 * yS - HIGHPASS_STAGE.a2 * yH;
      sum += yH * yH;
      count += 1;
      if (count === MINI_SAMPLES) {
        minis.push(sum);
        sum = 0;
        count = 0;
      }
    }
    this.z1Shelf[channel] = z1S;
    this.z2Shelf[channel] = z2S;
    this.z1High[channel] = z1H;
    this.z2High[channel] = z2H;
    this.channelMiniSum[channel] = sum;
    this.channelMiniCount[channel] = count;
    this.channelMiniEnergy[channel] = minis;
  }

  /**
   * 合并各声道小块能量（按时间对齐）。
   *
   * @returns 每 100ms 的跨声道能量和
   */
  private mergedMinis(): number[] {
    let length = Number.POSITIVE_INFINITY;
    for (const minis of this.channelMiniEnergy) {
      length = Math.min(length, minis.length);
    }
    if (!Number.isFinite(length) || length <= 0) {
      return [];
    }
    const merged: number[] = new Array<number>(length).fill(0);
    for (const minis of this.channelMiniEnergy) {
      for (let index = 0; index < length; index += 1) {
        merged[index] = (merged[index] ?? 0) + (minis[index] ?? 0);
      }
    }
    return merged;
  }

  /** 48kHz 采样总数。 */
  get length(): number {
    return this.resampledCount;
  }

  /**
   * 积分响度（LUFS）。
   *
   * @returns LUFS；静音返回 -Infinity
   */
  integratedLufs(): number {
    const blocks = this.blockEnergies();
    if (blocks.length === 0) {
      return -Infinity;
    }
    const gated = blocks.map((z) => ({ z, loudness: loudnessFromMeanSquare(z) }));
    const absolute = gated.filter((block) => block.loudness > ABSOLUTE_GATE);
    if (absolute.length === 0) {
      return -Infinity;
    }
    let meanZ = 0;
    for (const block of absolute) {
      meanZ += block.z;
    }
    meanZ /= absolute.length;
    const relativeThreshold = loudnessFromMeanSquare(meanZ) + RELATIVE_GATE;
    const relative = absolute.filter((block) => block.loudness > relativeThreshold);
    const finalBlocks = relative.length > 0 ? relative : absolute;
    let finalZ = 0;
    for (const block of finalBlocks) {
      finalZ += block.z;
    }
    finalZ /= finalBlocks.length;
    return loudnessFromMeanSquare(finalZ);
  }

  /**
   * 响度范围（LRA）。
   *
   * @returns LU
   */
  loudnessRange(): number {
    const energies = this.shortTermEnergies();
    if (energies.length === 0) {
      return 0;
    }
    const values = energies.map((value) => loudnessFromMeanSquare(value));
    const gated = values.filter((value) => value > ABSOLUTE_GATE).sort((a, b) => a - b);
    if (gated.length < 2) {
      return 0;
    }
    return Math.max(0, percentile(gated, 0.95) - percentile(gated, 0.1));
  }

  /**
   * 全量能量（含尾部）。
   *
   * @returns 平方和
   */
  private totalEnergy(): number {
    let total = 0;
    for (let c = 0; c < this.channelMiniEnergy.length; c += 1) {
      for (const value of this.channelMiniEnergy[c] ?? []) {
        total += value;
      }
      total += this.channelMiniSum[c] ?? 0;
    }
    return total;
  }

  /**
   * 积分块能量（400ms，步进 100ms）。
   *
   * @returns 每块均方值（跨声道求和）
   */
  private blockEnergies(): number[] {
    const length = this.resampledCount;
    const mini = this.mergedMinis();
    if (length <= 0 || mini.length === 0) {
      return [];
    }
    if (length < BLOCK_MINI * MINI_SAMPLES) {
      return [this.totalEnergy() / length];
    }
    const blocks: number[] = [];
    for (let start = 0; start + BLOCK_MINI <= mini.length; start += 1) {
      let sum = 0;
      for (let offset = 0; offset < BLOCK_MINI; offset += 1) {
        sum += mini[start + offset] ?? 0;
      }
      blocks.push(sum / (BLOCK_MINI * MINI_SAMPLES));
    }
    return blocks;
  }

  /**
   * 短时窗能量（3s，步进 1s）。
   *
   * @returns 每窗均方值
   */
  private shortTermEnergies(): number[] {
    const length = this.resampledCount;
    const mini = this.mergedMinis();
    if (length <= 0 || mini.length === 0) {
      return [];
    }
    if (length < SHORT_TERM_MINI * MINI_SAMPLES) {
      return [this.totalEnergy() / length];
    }
    const windows: number[] = [];
    for (let start = 0; start + SHORT_TERM_MINI <= mini.length; start += SHORT_TERM_STEP_MINI) {
      let sum = 0;
      for (let offset = 0; offset < SHORT_TERM_MINI; offset += 1) {
        sum += mini[start + offset] ?? 0;
      }
      windows.push(sum / (SHORT_TERM_MINI * MINI_SAMPLES));
    }
    return windows;
  }
}

export { StreamingResampler } from "./streaming-resampler";
export { StreamingTruePeak } from "./streaming-truepeak";
