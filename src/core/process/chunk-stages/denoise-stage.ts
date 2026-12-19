/**
 * 分块频域阶段：降噪（直方图噪声估计 + 谱减/Wiener）。
 *
 * 帧位置与整段实现逐帧对齐；OLA 只保留窗口大小的滚动缓冲，
 * 噪声谱与中位 RMS 由预分析阶段提供，保证分块与整段一致。
 */
import { fftRealInto, hann } from "../../dsp/fft";
import { StreamingFrameSource } from "../../measure/streaming-frames";
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import { FRAME, HOP, OlaBuffer, emptyChannels, mergeChannels, mergeOutput, mixMono, SpectralFrame } from "./ola";

/** 降噪预分析结果。 */
export interface DenoiseAnalysis {
  /** 每频点噪声功率。 */
  readonly noisePower: Float64Array;
  /** 帧 RMS 中位数。 */
  readonly medianRms: number;
  /** 帧数。 */
  readonly frameCount: number;
}

/** 降噪预分析探针：统计噪声谱并把输入原样传出。 */
export class DenoiseProbeStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "denoise";
  private readonly analyzer: DenoiseAnalyzer;
  private readonly source: StreamingFrameSource;

  /**
   * @param totalSamples 总采样
   * @param sampleRate 采样率
   */
  constructor(totalSamples: number, sampleRate: number) {
    this.analyzer = new DenoiseAnalyzer(sampleRate);
    this.source = new StreamingFrameSource(
      { fftSize: FRAME, hopSize: HOP, padLeft: 0, padRight: 0, strict: true },
      totalSamples,
      (frame) => this.analyzer.push(frame),
    );
  }

  /**
   * 处理一块：只做统计。
   *
   * @param input 输入
   * @param ctx 上下文
   * @param state 状态
   * @returns 直通输出
   */
  push(input: Float32Array[], _ctx: StageContext, state: StageState | null): StageEmit {
    this.source.push(mixMono(input));
    return {
      output: input,
      state: state ?? createStageState(this.moduleId, {}),
      warnings: [],
    };
  }

  /**
   * 结束统计。
   *
   * @param state 状态
   * @returns 空输出
   */
  flush(state: StageState): StageEmit {
    this.source.finish();
    return { output: [], state, warnings: [] };
  }

  /**
   * 生成分析结果。
   *
   * @param percentile 噪声分位（0–1）
   * @returns 分析结果
   */
  finish(percentile: number): DenoiseAnalysis {
    return this.analyzer.finish(percentile);
  }
}

/** 降噪设置。 */
export interface DenoisePlan {
  /** 模式。 */
  readonly mode: "spectral" | "wiener";
  /** 过减系数。 */
  readonly oversubtraction: number;
  /** 残留下限 dB。 */
  readonly floorDb: number;
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
  /** 噪声帧分位（%）。 */
  readonly noisePercentile: number;
  /** 预分析。 */
  readonly analysis: DenoiseAnalysis | null;
}

/**
 * 降噪预分析：逐帧累计每频点功率直方图与帧 RMS 直方图。
 */
export class DenoiseAnalyzer {
  /** 频点数。 */
  readonly bins = FRAME / 2 + 1;
  private readonly histogram: Int32Array;
  private readonly rmsHistogram = new Int32Array(512);
  private readonly window = hann(FRAME);
  private readonly frame = new SpectralFrame();
  private frameCount = 0;

  /**
   * @param sampleRate 采样率
   */
  constructor(private readonly sampleRate: number) {
    this.histogram = new Int32Array(this.bins * 256);
  }

  /**
   * 处理一帧（单声道混音）。
   *
   * @param mono 帧数据（长度 FRAME）
   */
  push(mono: Float32Array | Float64Array): void {
    const spectrum = this.frame;
    const mix = spectrum.mix;
    for (let i = 0; i < FRAME; i += 1) {
      mix[i] = Math.fround(mono[i] ?? 0) * (this.window[i] ?? 0);
    }
    fftRealInto(mix, spectrum.real, spectrum.imag);
    for (let bin = 0; bin < this.bins; bin += 1) {
      const re = spectrum.real[bin] ?? 0;
      const im = spectrum.imag[bin] ?? 0;
      const power = re * re + im * im;
      const db = power > 0 ? Math.max(-140, Math.min(60, 10 * Math.log10(power))) : -140;
      const bucket = Math.max(0, Math.min(255, Math.floor(((db + 140) / 200) * 255)));
      const index = bin * 256 + bucket;
      this.histogram[index] = (this.histogram[index] ?? 0) + 1;
    }
    let squares = 0;
    for (let i = 0; i < FRAME; i += 1) {
      const value = mix[i] ?? 0;
      squares += value * value;
    }
    const rms = Math.sqrt(squares / FRAME);
    const rmsDb = rms > 0 ? Math.max(-120, Math.min(0, 20 * Math.log10(rms))) : -120;
    const bucket = Math.max(0, Math.min(511, Math.floor(((rmsDb + 120) / 120) * 511)));
    this.rmsHistogram[bucket] = (this.rmsHistogram[bucket] ?? 0) + 1;
    this.frameCount += 1;
  }

  /**
   * 生成分析结果。
   *
   * @param percentile 噪声分位（0–1）
   * @returns 分析结果
   */
  finish(percentile: number): DenoiseAnalysis {
    const noisePower = new Float64Array(this.bins);
    for (let bin = 0; bin < this.bins; bin += 1) {
      let total = 0;
      for (let bucket = 0; bucket < 256; bucket += 1) {
        total += this.histogram[bin * 256 + bucket] ?? 0;
      }
      if (total === 0) {
        noisePower[bin] = 0;
        continue;
      }
      const target = Math.max(0, Math.min(total - 1, Math.floor((total - 1) * percentile)));
      let accumulated = 0;
      let chosen = 0;
      for (let bucket = 0; bucket < 256; bucket += 1) {
        accumulated += this.histogram[bin * 256 + bucket] ?? 0;
        if (accumulated > target) {
          chosen = bucket;
          break;
        }
      }
      const db = (chosen / 255) * 200 - 140;
      noisePower[bin] = Math.pow(10, db / 10);
    }
    let rmsTotal = 0;
    for (const count of this.rmsHistogram) {
      rmsTotal += count;
    }
    let medianBucket = 0;
    let accumulated = 0;
    for (let bucket = 0; bucket < this.rmsHistogram.length; bucket += 1) {
      accumulated += this.rmsHistogram[bucket] ?? 0;
      if (accumulated >= Math.floor(rmsTotal / 2) + 1) {
        medianBucket = bucket;
        break;
      }
    }
    const medianDb = (medianBucket / 511) * 120 - 120;
    return { noisePower, medianRms: Math.pow(10, medianDb / 20), frameCount: this.frameCount };
  }

  /** 帧数。 */
  get frames(): number {
    return this.frameCount;
  }

  /** 采样率。 */
  get rate(): number {
    return this.sampleRate;
  }
}

/** 降噪阶段。 */
export class DenoiseStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "denoise";
  private readonly window = hann(FRAME);
  private readonly plan: DenoisePlan;
  private readonly ola: OlaBuffer;
  private readonly frame = new SpectralFrame();
  private buffer: Float32Array[] = [];
  private bufferStart = 0;
  private frameIndex = 0;
  private maxReduction = 0;
  private skipped = false;

  /**
   * @param plan 设置
   * @param channels 声道数
   * @param totalSamples 总采样数
   */
  constructor(
    plan: DenoisePlan,
    private readonly channels: number,
    private readonly totalSamples: number,
  ) {
    this.plan = plan;
    this.ola = new OlaBuffer(channels, totalSamples);
  }

  /**
   * 处理一块。
   *
   * @param input 输入
   * @param ctx 上下文
   * @param state 状态
   * @returns 输出
   */
  push(input: Float32Array[], ctx: StageContext, state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    this.buffer = mergeChannels(this.buffer, input);
    this.frameIndex = typeof data.frameIndex === "number" ? data.frameIndex : this.frameIndex;
    this.bufferStart = typeof data.bufferStart === "number" ? data.bufferStart : this.bufferStart;
    this.maxReduction = typeof data.maxReduction === "number" ? data.maxReduction : this.maxReduction;
    this.skipped = data.skipped === true || this.skipped;
    const analysis = this.plan.analysis;
    if (!analysis || analysis.frameCount === 0) {
      this.skipped = true;
      this.buffer = [];
      return {
        output: input.map((channel) => channel.slice()),
        state: this.snapshot(),
        warnings: ["DENOISE_SKIPPED_SHORT_INPUT"],
      };
    }
    const output: Float32Array[][] = [];
    const maxFrames = Math.floor((this.totalSamples - FRAME) / HOP) + 1;
    while (
      this.frameIndex < maxFrames &&
      this.frameIndex * HOP + FRAME <= this.bufferStart + (this.buffer[0]?.length ?? 0)
    ) {
      const start = this.frameIndex * HOP - this.bufferStart;
      const restored = this.processFrame(start, analysis);
      this.ola.add(this.frameIndex * HOP, restored, this.window);
      this.frameIndex += 1;
      output.push(this.ola.emit(this.frameIndex * HOP, true, this.buffer, this.bufferStart));
      this.ola.compact(this.frameIndex * HOP);
    }
    const consumed = Math.max(0, (this.frameIndex - 1) * HOP - this.bufferStart);
    this.buffer = this.buffer.map((channel) => channel.slice(Math.min(channel.length, consumed)));
    this.bufferStart += consumed;
    return { output: mergeOutput(output, this.channels), state: this.snapshot(), warnings: this.warnings() };
  }

  /**
   * 输入结束，保留不足一帧的尾音。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    readStageData(state, this.moduleId);
    return {
      output: this.skipped
        ? emptyChannels(this.channels)
        : this.ola.emit(this.totalSamples, true, this.buffer, this.bufferStart),
      state: createStageState(this.moduleId, { frameIndex: this.frameIndex }),
      warnings: this.warnings(),
    };
  }

  /**
   * 处理一帧。
   *
   * @param start 帧起始
   * @param analysis 预分析
   * @returns 时域帧
   */
  private processFrame(start: number, analysis: DenoiseAnalysis): Float64Array[] {
    const spectrum = this.frame;
    spectrum.analyze(this.buffer, start, this.window, this.channels);
    const { mix, gains } = spectrum;
    let frameSquares = 0;
    for (let i = 0; i < FRAME; i += 1) {
      const value = mix[i] ?? 0;
      frameSquares += value * value;
    }
    const frameRms = Math.sqrt(frameSquares / FRAME);
    const transient = analysis.medianRms > 0 && frameRms > analysis.medianRms * 1.5;
    const maxReduction = Math.max(0, Math.min(18, this.plan.maxReductionDb));
    const floor = Math.max(-24, Math.min(0, this.plan.floorDb));
    const oversub = Math.max(1, Math.min(3, this.plan.oversubtraction));
    if (analysis.noisePower.length < gains.length) gains.fill(1, analysis.noisePower.length);
    for (let bin = 0; bin < analysis.noisePower.length; bin += 1) {
      const re = spectrum.real[bin] ?? 0;
      const im = spectrum.imag[bin] ?? 0;
      const signalPower = re * re + im * im;
      const noise = analysis.noisePower[bin] ?? 0;
      let gain = 1;
      if (this.plan.mode === "wiener") {
        gain = signalPower / (signalPower + noise * oversub + 1e-12);
      } else {
        gain = Math.max(0, 1 - (noise * oversub) / (signalPower + 1e-12));
      }
      let gainDb = 20 * Math.log10(Math.max(gain, 1e-4));
      gainDb = Math.max(gainDb, -maxReduction);
      if (transient) {
        gainDb = Math.max(gainDb, -6);
      }
      gainDb = Math.max(gainDb, Math.min(0, floor));
      const linear = Math.pow(10, gainDb / 20);
      this.maxReduction = Math.max(this.maxReduction, -gainDb);
      gains[bin] = linear;
    }
    return spectrum.restore(this.buffer, start, this.window);
  }

  /**
   * 生成状态快照。
   *
   * @returns 状态
   */
  private snapshot(): StageState {
    return createStageState(this.moduleId, {
      frameIndex: this.frameIndex,
      bufferStart: this.bufferStart,
      maxReduction: this.maxReduction,
      skipped: this.skipped,
    });
  }

  /**
   * 警告。
   *
   * @returns 警告列表
   */
  private warnings(): string[] {
    return this.maxReduction > 0.1 ? [`DENOISE_MAX_${this.maxReduction.toFixed(2)}DB`] : [];
  }
}
