/**
 * 流式帧分析：按整段实现的帧对齐（padding / hop）产出 FFT 帧，
 * 供频谱、修复诊断与演奏性指标复用，内存与音频长度无关。
 */
import { fftRealInto, hann, sqrtHann } from "../dsp/fft";
import type { EventMeasurement } from "./types";

/** 帧源选项。 */
export interface FrameSourceOptions {
  /** FFT 长度。 */
  readonly fftSize: number;
  /** 帧步长。 */
  readonly hopSize: number;
  /** 左侧补零数。 */
  readonly padLeft: number;
  /** 右侧补零数。 */
  readonly padRight: number;
  /** 是否只处理完整帧（不做两侧补零）。 */
  readonly strict?: boolean;
}

/** 帧回调。 */
export type FrameCallback = (frame: Float64Array, frameIndex: number) => void;

/**
 * 流式帧源：按绝对帧索引对齐，与整段实现的帧位置逐一对应。
 */
export class StreamingFrameSource {
  private readonly options: FrameSourceOptions;
  private readonly onFrame: FrameCallback;
  private readonly totalSamples: number;
  private buffer: Float64Array;
  private bufferStart = 0;
  private pushed = 0;
  private frameIndex = 0;
  private readonly frameBuffer: Float64Array;

  /**
   * @param options 选项
   * @param totalSamples 总采样数
   * @param onFrame 帧回调
   */
  constructor(options: FrameSourceOptions, totalSamples: number, onFrame: FrameCallback) {
    this.options = options;
    this.onFrame = onFrame;
    this.totalSamples = Math.max(0, Math.round(totalSamples));
    this.buffer = new Float64Array(0);
    this.frameBuffer = new Float64Array(options.fftSize);
  }

  /**
   * 推入单声道块。
   *
   * @param mono 单声道采样
   */
  push(mono: Float32Array | Float64Array): void {
    if (mono.length === 0) {
      return;
    }
    const merged = new Float64Array(this.buffer.length + mono.length);
    merged.set(this.buffer, 0);
    merged.set(mono, this.buffer.length);
    this.buffer = merged;
    this.pushed += mono.length;
    this.drain(false);
  }

  /**
   * 冲刷剩余帧（补零）。
   */
  finish(): void {
    this.pushed = this.totalSamples;
    this.drain(true);
  }

  /**
   * 产出可确定的帧。
   *
   * @param final 是否结束
   */
  private drain(final: boolean): void {
    const { fftSize, hopSize, padLeft, padRight } = this.options;
    const strict = this.options.strict === true;
    while (true) {
      const start = this.frameIndex * hopSize;
      const sourceStart = strict ? start : start - padLeft;
      const sourceEnd = sourceStart + fftSize;
      if (strict) {
        if (sourceStart + fftSize > this.totalSamples) {
          break;
        }
      } else if (final) {
        if (start >= padLeft + this.totalSamples + padRight) {
          break;
        }
      }
      if (!final && sourceEnd > this.pushed) {
        break;
      }
      const frame = this.frameBuffer;
      const first = Math.max(sourceStart, this.bufferStart);
      const end = Math.min(sourceEnd, this.totalSamples, this.bufferStart + this.buffer.length);
      if (end - first < fftSize) frame.fill(0);
      if (end > first) {
        frame.set(this.buffer.subarray(first - this.bufferStart, end - this.bufferStart), first - sourceStart);
      }
      this.onFrame(frame, this.frameIndex);
      this.frameIndex += 1;
    }
    // 严格模式没有左侧补零，同样只需保留下一帧会用到的尾部。
    const keepFrom = this.frameIndex * hopSize - (strict ? 0 : padLeft);
    const drop = final ? this.buffer.length : Math.min(this.buffer.length, keepFrom - this.bufferStart);
    if (drop > 0) {
      this.buffer = this.buffer.slice(drop);
      this.bufferStart += drop;
    }
  }
}

/** 平均功率谱累积器。 */
export class PowerSpectrumAccumulator {
  /** 频点数。 */
  readonly bins: number;
  /** 累积功率。 */
  readonly power: Float64Array;
  /** 帧数。 */
  frameCount = 0;
  private readonly window: Float64Array;
  private readonly real: Float64Array;
  private readonly imag: Float64Array;
  private readonly windowed: Float64Array;
  private readonly fftSize: number;

  /**
   * @param fftSize FFT 长度
   */
  constructor(fftSize: number) {
    this.fftSize = fftSize;
    this.bins = fftSize / 2 + 1;
    this.power = new Float64Array(this.bins);
    this.window = sqrtHann(fftSize);
    this.real = new Float64Array(fftSize);
    this.imag = new Float64Array(fftSize);
    this.windowed = new Float64Array(fftSize);
  }

  /**
   * 处理一帧（输入为未加窗的原始帧）。
   *
   * @param frame 帧
   */
  push(frame: Float64Array): void {
    const window = this.window;
    const windowed = this.windowed;
    for (let i = 0; i < this.fftSize; i += 1) {
      windowed[i] = (frame[i] ?? 0) * (window[i] ?? 0);
    }
    fftRealInto(windowed, this.real, this.imag);
    for (let k = 0; k < this.bins; k += 1) {
      const re = this.real[k] ?? 0;
      const im = this.imag[k] ?? 0;
      this.power[k] = (this.power[k] ?? 0) + re * re + im * im;
    }
    this.frameCount += 1;
  }

  /**
   * 归一化平均功率谱（与 averagePowerSpectrum 同口径）。
   *
   * @returns 平均功率谱
   */
  average(): Float64Array {
    const result = Float64Array.from(this.power);
    if (this.frameCount === 0) {
      return result;
    }
    let windowPower = 0;
    for (let i = 0; i < this.fftSize; i += 1) {
      const value = this.window[i] ?? 0;
      windowPower += value * value;
    }
    const scale = 1 / (this.frameCount * windowPower);
    for (let k = 0; k < this.bins; k += 1) {
      result[k] = (result[k] ?? 0) * scale;
    }
    return result;
  }
}

/** 修复诊断帧统计。 */
export class RepairFrameStats {
  /** 每帧 RMS dB。 */
  readonly frameDb: number[] = [];
  /** 每帧 20–100Hz 能量占比。 */
  readonly lowRatio: number[] = [];
  private readonly window: Float64Array;
  private readonly real: Float64Array;
  private readonly imag: Float64Array;
  private readonly windowed: Float64Array;
  private readonly fftSize: number;
  private readonly binHz: number;

  /**
   * @param fftSize FFT 长度
   * @param sampleRate 采样率
   */
  constructor(fftSize: number, sampleRate: number) {
    this.fftSize = fftSize;
    this.binHz = sampleRate / fftSize;
    this.window = sqrtHann(fftSize);
    this.real = new Float64Array(fftSize);
    this.imag = new Float64Array(fftSize);
    this.windowed = new Float64Array(fftSize);
  }

  /**
   * 处理一帧。
   *
   * @param frame 帧
   */
  push(frame: Float64Array): void {
    let squares = 0;
    const windowed = this.windowed;
    for (let i = 0; i < this.fftSize; i += 1) {
      const value = frame[i] ?? 0;
      squares += value * value;
      windowed[i] = value * (this.window[i] ?? 0);
    }
    const rms = Math.sqrt(squares / this.fftSize);
    this.frameDb.push(rms > 0 ? Math.max(-120, 20 * Math.log10(rms)) : -120);
    fftRealInto(windowed, this.real, this.imag);
    let low = 0;
    let total = 0;
    const bins = this.fftSize / 2;
    for (let bin = 1; bin <= bins; bin += 1) {
      const re = this.real[bin] ?? 0;
      const im = this.imag[bin] ?? 0;
      const value = re * re + im * im;
      total += value;
      const frequency = bin * this.binHz;
      if (frequency >= 20 && frequency <= 100) {
        low += value;
      }
    }
    this.lowRatio.push(total > 0 ? low / total : 0);
  }
}

/** 演奏性帧统计。 */
export class PerformanceFrameStats {
  /** 每帧 spectral flux。 */
  readonly flux: number[] = [];
  /** 全帧最大幅度。 */
  maxMagnitude = 0;
  private readonly window: Float64Array;
  private readonly real: Float64Array;
  private readonly imag: Float64Array;
  private readonly windowed: Float64Array;
  private readonly fftSize: number;
  private previous: Float64Array | null = null;
  private readonly magnitudeA: Float64Array;
  private readonly magnitudeB: Float64Array;
  private useA = true;

  /**
   * @param fftSize FFT 长度
   */
  constructor(fftSize: number) {
    this.fftSize = fftSize;
    this.window = sqrtHann(fftSize);
    this.real = new Float64Array(fftSize);
    this.imag = new Float64Array(fftSize);
    this.windowed = new Float64Array(fftSize);
    this.magnitudeA = new Float64Array(fftSize / 2 + 1);
    this.magnitudeB = new Float64Array(fftSize / 2 + 1);
  }

  /**
   * 处理一帧。
   *
   * @param frame 帧
   */
  push(frame: Float64Array): void {
    const windowed = this.windowed;
    for (let i = 0; i < this.fftSize; i += 1) {
      windowed[i] = (frame[i] ?? 0) * (this.window[i] ?? 0);
    }
    fftRealInto(windowed, this.real, this.imag);
    const magnitude = this.useA ? this.magnitudeA : this.magnitudeB;
    const bins = this.fftSize / 2 + 1;
    for (let k = 0; k < bins; k += 1) {
      const value = Math.hypot(this.real[k] ?? 0, this.imag[k] ?? 0);
      magnitude[k] = value;
      if (value > this.maxMagnitude) {
        this.maxMagnitude = value;
      }
    }
    if (this.previous) {
      let sum = 0;
      for (let k = 0; k < bins; k += 1) {
        const difference = (magnitude[k] ?? 0) - (this.previous[k] ?? 0);
        if (difference > 0) {
          sum += difference * difference;
        }
      }
      this.flux.push(Math.sqrt(sum));
    }
    this.previous = magnitude;
    this.useA = !this.useA;
  }
}

/** 单声道混合。 */
export function mixMono(channels: readonly Float32Array[]): Float32Array {
  const first = channels[0];
  if (!first) {
    return new Float32Array(0);
  }
  if (channels.length === 1) {
    return first;
  }
  const second = channels[1];
  if (!second) {
    return first;
  }
  const length = Math.min(first.length, second.length);
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    mono[i] = ((first[i] ?? 0) + (second[i] ?? 0)) / 2;
  }
  return mono;
}

/** 静音阈值（与 repair-diagnostics 一致）。 */
const DROPOUT_THRESHOLD = 1e-5;

/** 采样级事件统计（爆音 / 掉音 / 哼声）。 */
export class SampleEventStats {
  private readonly clicks: number[] = [];
  private clickCount = 0;
  private lastClick = Number.NEGATIVE_INFINITY;
  private dropoutPositions: number[] = [];
  private dropoutCount = 0;
  private runStart = -1;
  private run = 0;
  private previous = 0;
  private sampleIndex = 0;
  private sumSquares = 0;
  private readonly humSin: number[];
  private readonly humCos: number[];
  private readonly omega: number[];
  private readonly sampleRate: number;
  private readonly step: number;
  private counted = 0;

  /**
   * @param sampleRate 采样率
   * @param totalSamples 总采样数（用于与整段实现一致的抽样步长）
   */
  constructor(sampleRate: number, totalSamples = 0) {
    this.sampleRate = sampleRate;
    this.omega = [50, 100, 150, 60, 120, 180].map((hz) => (2 * Math.PI * hz) / sampleRate);
    this.humSin = [0, 0, 0, 0, 0, 0];
    this.humCos = [0, 0, 0, 0, 0, 0];
    this.step = Math.max(1, Math.floor(Math.max(0, totalSamples) / 200000));
  }

  /**
   * 推入单声道块。
   *
   * @param mono 单声道
   */
  push(mono: Float32Array): void {
    for (let i = 0; i < mono.length; i += 1) {
      const value = mono[i] ?? 0;
      this.sumSquares += value * value;
      const difference = Math.abs(value - this.previous);
      if (difference > 0.45 && Math.abs(value) > 0.1) {
        this.clickCount += 1;
        const index = this.sampleIndex;
        if (index - this.lastClick >= 64) {
          if (this.clicks.length < 64) {
            this.clicks.push(index);
          }
          this.lastClick = index;
        }
      }
      if (Math.abs(value) < DROPOUT_THRESHOLD) {
        if (this.run === 0) {
          this.runStart = this.sampleIndex;
        }
        this.run += 1;
      } else {
        if (this.run >= 48) {
          this.dropoutCount += 1;
          if (this.dropoutPositions.length < 64) {
            this.dropoutPositions.push(this.runStart);
          }
        }
        this.run = 0;
        this.runStart = -1;
      }
      if (this.sampleIndex % this.step === 0) {
        for (let h = 0; h < 6; h += 1) {
          const omega = this.omega[h] ?? 0;
          this.humSin[h] = (this.humSin[h] ?? 0) + value * Math.sin(omega * this.sampleIndex);
          this.humCos[h] = (this.humCos[h] ?? 0) + value * Math.cos(omega * this.sampleIndex);
        }
        this.counted += 1;
      }
      this.previous = value;
      this.sampleIndex += 1;
    }
  }

  /**
   * 结束（处理尾部掉音）。
   *
   * @returns 汇总
   */
  finish(): {
    readonly clicks: EventMeasurement;
    readonly dropouts: EventMeasurement;
    readonly meanSquare: number;
    readonly count: number;
    readonly hum50: number;
    readonly hum60: number;
  } {
    if (this.run >= 48) {
      this.dropoutCount += 1;
      if (this.dropoutPositions.length < 64) {
        this.dropoutPositions.push(this.runStart);
      }
    }
    const count = this.sampleIndex;
    const meanSquare = count > 0 ? this.sumSquares / count : 0;
    const hum = (base: number): number => {
      if (meanSquare <= 1e-12 || this.counted === 0) {
        return 0;
      }
      let ratio = 0;
      for (let harmonic = 0; harmonic < 3; harmonic += 1) {
        const sin = this.humSin[base + harmonic] ?? 0;
        const cos = this.humCos[base + harmonic] ?? 0;
        const amplitude = (2 * Math.sqrt(sin * sin + cos * cos)) / this.counted;
        ratio += (amplitude * amplitude) / 2 / meanSquare;
      }
      return Math.max(0, Math.min(60, 10 * Math.log10(Math.max(ratio, 1e-9)) + 30));
    };
    return {
      clicks: { count: this.clickCount, positions: this.clicks },
      dropouts: { count: this.dropoutCount, positions: this.dropoutPositions },
      meanSquare,
      count,
      hum50: hum(0),
      hum60: hum(3),
    };
  }

  /** 采样率（供调用方标记）。 */
  get rate(): number {
    return this.sampleRate;
  }
}

/** 汉宁窗（导出以便测试与复用）。 */
export { hann };
