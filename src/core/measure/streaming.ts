/**
 * 流式测量：单遍累加生成与 `measure()` 同结构的 `MeasurementResult`。
 *
 * 重指标（频谱、响度、真峰值、修复诊断、演奏性）全部使用定长状态与帧级标量，
 * 不保留整段音频；帧位置与整段实现逐一对应。
 */
import type { AudioSource } from "../audio/AudioSource";
import { AudioLensError } from "../errors";
import { estimateReverbRatio, percentileSorted, sibilanceRatioFromPower } from "./repair-diagnostics";
import { spectrumFromPower } from "./spectrum";
import { performanceFromFlux } from "./performance";
import {
  PerformanceFrameStats,
  PowerSpectrumAccumulator,
  RepairFrameStats,
  SampleEventStats,
  StreamingFrameSource,
  mixMono,
} from "./streaming-frames";
import { StreamingLoudness, StreamingTruePeak } from "./streaming-loudness";
import { StereoBandTracker } from "./streaming-band";
import type { MeasurementResult } from "./types";

/** 频谱 FFT 长度。 */
const SPECTRUM_FFT = 4096;
/** 修复诊断帧长与步长。 */
const REPAIR_FFT = 1024;
const REPAIR_HOP = 512;
/** 演奏性帧长与步长。 */
const PERFORMANCE_FFT = 1024;
const PERFORMANCE_HOP = 256;
/** 静音帧长。 */
const SILENCE_FRAME = 1024;
/** 静音阈值。 */
const SILENCE_RMS_DB = -60;
/** 段落数。 */
const SECTION_COUNT = 8;

/**
 * 把 -Infinity / NaN 映射为 -120。
 *
 * @param value 输入
 * @returns 有限值
 */
function finiteDb(value: number): number {
  return Number.isFinite(value) ? value : -120;
}

/** 流式测量会话。 */
export class StreamingMeasurement {
  private readonly sampleRate: number;
  private readonly channels: number;
  private readonly totalSamples: number;
  private readonly loudness: StreamingLoudness;
  private readonly truePeak: StreamingTruePeak;
  private readonly spectrumSource: StreamingFrameSource;
  private readonly spectrum: PowerSpectrumAccumulator;
  private readonly repairSource: StreamingFrameSource;
  private readonly repairFrames: RepairFrameStats;
  private readonly performanceSource: StreamingFrameSource;
  private readonly performanceFrames: PerformanceFrameStats;
  private readonly events: SampleEventStats;
  private readonly bandTracker: StereoBandTracker;
  private readonly silenceCarry: Float32Array[];
  private readonly sectionSquares: number[] = new Array<number>(SECTION_COUNT).fill(0);
  private readonly sectionLength: number;
  private peak = 0;
  private sumSquares = 0;
  private sampleCount = 0;
  private clippingCount = 0;
  private longestRun = 0;
  private readonly channelRuns: number[];
  private readonly channelSums: number[];
  private readonly channelCounts: number[];
  private pushedSamples = 0;
  private finished = false;

  /**
   * @param sampleRate 采样率
   * @param channels 声道数
   * @param totalSamples 每声道总采样数
   */
  constructor(sampleRate: number, channels: number, totalSamples: number) {
    if (!(sampleRate > 0)) {
      throw new AudioLensError("PARAM_INVALID", `采样率非法：${sampleRate}`);
    }
    if (channels < 1 || channels > 2) {
      throw new AudioLensError("PARAM_INVALID", `声道数非法：${channels}`);
    }
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.totalSamples = Math.max(0, Math.round(totalSamples));
    this.loudness = new StreamingLoudness(channels, sampleRate);
    this.truePeak = new StreamingTruePeak(channels);
    this.spectrum = new PowerSpectrumAccumulator(SPECTRUM_FFT);
    this.spectrumSource = new StreamingFrameSource(
      {
        fftSize: SPECTRUM_FFT,
        hopSize: SPECTRUM_FFT / 4,
        padLeft: SPECTRUM_FFT - SPECTRUM_FFT / 4,
        padRight: SPECTRUM_FFT,
      },
      this.totalSamples,
      (frame) => this.spectrum.push(frame),
    );
    this.repairFrames = new RepairFrameStats(REPAIR_FFT, sampleRate);
    this.repairSource = new StreamingFrameSource(
      { fftSize: REPAIR_FFT, hopSize: REPAIR_HOP, padLeft: 0, padRight: 0, strict: true },
      this.totalSamples,
      (frame) => this.repairFrames.push(frame),
    );
    this.performanceFrames = new PerformanceFrameStats(PERFORMANCE_FFT);
    this.performanceSource = new StreamingFrameSource(
      { fftSize: PERFORMANCE_FFT, hopSize: PERFORMANCE_HOP, padLeft: 0, padRight: 0, strict: true },
      this.totalSamples,
      (frame) => this.performanceFrames.push(frame),
    );
    this.events = new SampleEventStats(sampleRate, this.totalSamples);
    this.bandTracker = new StereoBandTracker(channels, sampleRate);
    this.silenceCarry = Array.from({ length: channels }, () => new Float32Array(0));
    this.channelRuns = new Array<number>(channels).fill(0);
    this.channelSums = new Array<number>(channels).fill(0);
    this.channelCounts = new Array<number>(channels).fill(0);
    this.sectionLength = Math.floor(this.totalSamples / SECTION_COUNT);
  }

  /** 已推入采样数。 */
  get processedSamples(): number {
    return this.pushedSamples;
  }

  /**
   * 推入一块采样。
   *
   * @param channels 每声道采样
   * @throws AudioLensError 已结束或长度不一致
   */
  push(channels: readonly Float32Array[]): void {
    if (this.finished) {
      throw new AudioLensError("DSP_INVALID_LENGTH", "流式测量已结束");
    }
    const length = channels[0]?.length ?? 0;
    if (length === 0) {
      return;
    }
    for (let c = 0; c < this.channels; c += 1) {
      if ((channels[c]?.length ?? 0) !== length) {
        throw new AudioLensError("DSP_INVALID_LENGTH", "流式测量要求声道等长");
      }
    }
    const mono = mixMono(channels);
    this.accumulateBasic(channels, length);
    this.bandTracker.push(channels);
    this.loudness.push(channels);
    this.truePeak.push(channels);
    this.spectrumSource.push(mono);
    this.repairSource.push(mono);
    this.performanceSource.push(mono);
    this.events.push(mono);
    if (this.sectionLength > 0) {
      const base = this.pushedSamples;
      for (let i = 0; i < mono.length; i += 1) {
        const section = Math.min(SECTION_COUNT - 1, Math.floor((base + i) / this.sectionLength));
        this.sectionSquares[section] = (this.sectionSquares[section] ?? 0) + (mono[i] ?? 0) * (mono[i] ?? 0);
      }
    }
    this.pushedSamples += length;
  }

  /**
   * 基础统计：峰值、RMS、削波、DC、静音帧。
   *
   * @param channels 声道
   * @param length 长度
   */
  private accumulateBasic(channels: readonly Float32Array[], length: number): void {
    for (let c = 0; c < this.channels; c += 1) {
      const channel = channels[c];
      if (!channel) {
        continue;
      }
      let run = this.channelRuns[c] ?? 0;
      for (let i = 0; i < length; i += 1) {
        const value = channel[i] ?? 0;
        const absolute = Math.abs(value);
        if (absolute > this.peak) {
          this.peak = absolute;
        }
        this.sumSquares += value * value;
        this.channelSums[c] = (this.channelSums[c] ?? 0) + value;
        if (absolute >= 0.9985) {
          this.clippingCount += 1;
          run += 1;
          if (run > this.longestRun) {
            this.longestRun = run;
          }
        } else {
          run = 0;
        }
      }
      this.channelRuns[c] = run;
      this.channelCounts[c] = (this.channelCounts[c] ?? 0) + length;
      this.sampleCount += length;
    }
    this.accumulateSilence(channels, length);
  }

  /**
   * 静音帧统计（1024 采样帧，跨声道合并能量）。
   *
   * @param channels 声道
   * @param length 长度
   */
  private accumulateSilence(channels: readonly Float32Array[], length: number): void {
    for (let c = 0; c < this.channels; c += 1) {
      const channel = channels[c];
      const carry = this.silenceCarry[c] ?? new Float32Array(0);
      const merged = new Float32Array(carry.length + length);
      merged.set(carry, 0);
      if (channel) {
        merged.set(channel, carry.length);
      }
      this.silenceCarry[c] = merged;
    }
    const threshold = Math.pow(10, SILENCE_RMS_DB / 20);
    while (this.silenceCarry.every((carry) => carry.length >= SILENCE_FRAME)) {
      let energy = 0;
      for (const carry of this.silenceCarry) {
        for (let i = 0; i < SILENCE_FRAME; i += 1) {
          const value = carry[i] ?? 0;
          energy += value * value;
        }
      }
      const samples = SILENCE_FRAME * this.silenceCarry.length;
      const rms = samples > 0 ? Math.sqrt(energy / samples) : 0;
      if (rms < threshold) {
        this.silentFrames += 1;
      }
      this.silenceFrameCount += 1;
      for (let c = 0; c < this.silenceCarry.length; c += 1) {
        this.silenceCarry[c] = (this.silenceCarry[c] ?? new Float32Array(0)).slice(SILENCE_FRAME);
      }
    }
  }

  private silentFrames = 0;
  private silenceFrameCount = 0;

  /**
   * 结束并生成结果。
   *
   * @returns 测量结果
   * @throws AudioLensError 重复结束
   */
  finish(): MeasurementResult {
    if (this.finished) {
      throw new AudioLensError("DSP_INVALID_LENGTH", "流式测量已结束");
    }
    this.finished = true;
    this.spectrumSource.finish();
    this.repairSource.finish();
    this.performanceSource.finish();
    this.loudness.finish();
    const truePeak = this.truePeak.finish();
    const events = this.events.finish();
    const length = this.pushedSamples;
    const peak = this.peak;
    const peakDb = peak > 0 ? 20 * Math.log10(peak) : -120;
    const rms = this.sampleCount > 0 ? Math.sqrt(this.sumSquares / this.sampleCount) : 0;
    const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120;
    const crestDb = rms > 0 ? peakDb - rmsDb : 0;
    const clippings = this.clippingCount;
    const clipping = {
      count: clippings,
      longestRun: this.longestRun,
      ratio: this.sampleCount > 0 ? clippings / this.sampleCount : 0,
    };
    const means = this.channelSums.map((sum, index) => sum / Math.max(1, this.channelCounts[index] ?? 0));
    const dcOffset = {
      left: means[0] ?? 0,
      right: means[1] ?? 0,
      maxAbs: Math.max(Math.abs(means[0] ?? 0), Math.abs(means[1] ?? 0)),
    };
    const silenceRatio = this.silenceFrameCount > 0 ? this.silentFrames / this.silenceFrameCount : 0;
    const spectrum = spectrumFromPower(this.spectrum.average(), this.sampleRate, SPECTRUM_FFT);
    const performance = performanceFromFlux(
      this.performanceFrames.flux,
      this.performanceFrames.maxMagnitude,
      this.sectionRange(),
    );
    const stereo = this.bandTracker.stereo();
    const repair = this.repairResult(events);
    const stereoBand = this.bandTracker.stereoBand();
    return {
      schemaVersion: 1,
      sampleRate: this.sampleRate,
      channels: this.channels,
      samplesPerChannel: length,
      peakDb: finiteDb(peakDb),
      rmsDb: finiteDb(rmsDb),
      crestDb: finiteDb(crestDb),
      lufs: finiteDb(this.loudness.integratedLufs()),
      lra: finiteDb(this.loudness.loudnessRange()),
      truePeakDbtp: finiteDb(truePeak),
      clipping,
      dcOffset,
      correlation: Number.isFinite(stereo.correlation) ? stereo.correlation : 1,
      sideMidDb: finiteDb(stereo.sideMidDb),
      silenceRatio: Number.isFinite(silenceRatio) ? silenceRatio : 0,
      bands: spectrum.bands,
      mudDb: finiteDb(spectrum.mudDb),
      harshDb: finiteDb(spectrum.harshDb),
      lowNullDb: finiteDb(spectrum.lowNullDb),
      hfCutoffHz: Number.isFinite(spectrum.hfCutoffHz) ? spectrum.hfCutoffHz : 0,
      resonances: spectrum.resonances,
      performance,
      repair,
      stereoBand,
    };
  }

  /**
   * 8 段能量范围。
   *
   * @returns dB
   */
  private sectionRange(): number {
    if (this.sectionLength <= 0) {
      return 0;
    }
    let minimum = Number.POSITIVE_INFINITY;
    let maximum = Number.NEGATIVE_INFINITY;
    for (const squares of this.sectionSquares) {
      const rms = Math.sqrt(squares / this.sectionLength);
      const db = rms > 0 ? 20 * Math.log10(rms) : -120;
      minimum = Math.min(minimum, db);
      maximum = Math.max(maximum, db);
    }
    return maximum - minimum;
  }

  /**
   * 修复诊断结果。
   *
   * @param events 采样事件汇总
   * @returns 修复诊断
   */
  private repairResult(events: ReturnType<SampleEventStats["finish"]>): MeasurementResult["repair"] {
    const rms = events.count > 0 ? Math.sqrt(events.meanSquare) : 0;
    const silent = !(rms > 1e-6);
    const frameDb = this.repairFrames.frameDb;
    const sorted = [...frameDb].sort((a, b) => a - b);
    const noiseFloorDb = silent ? -120 : percentileSorted(sorted, 0.1);
    const activeDb = silent ? -120 : percentileSorted(sorted, 0.9);
    const power = this.spectrum.average();
    return {
      noiseFloorDb,
      snrDb: silent ? 0 : Math.max(0, activeDb - noiseFloorDb),
      hum50Db: silent ? 0 : events.hum50,
      hum60Db: silent ? 0 : events.hum60,
      clicks: silent ? { count: 0, positions: [] } : events.clicks,
      dropouts: silent ? { count: 0, positions: [] } : events.dropouts,
      reverbRatio: silent ? 0 : estimateReverbRatio(frameDb),
      sibilanceRatio: silent ? 0 : sibilanceRatioFromPower(power, this.sampleRate, SPECTRUM_FFT),
      plosiveCount: silent ? 0 : countPlosives(frameDb, this.repairFrames.lowRatio),
    };
  }
}

/**
 * 统计爆破音数量。
 *
 * @param frameDb 帧 RMS dB
 * @param lowRatio 低频占比
 * @returns 数量
 */
function countPlosives(frameDb: readonly number[], lowRatio: readonly number[]): number {
  let count = 0;
  let lastFrame = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < frameDb.length; i += 1) {
    if ((lowRatio[i] ?? 0) > 0.5 && (frameDb[i] ?? -120) > -35) {
      if (i - lastFrame >= 8) {
        count += 1;
      }
      lastFrame = i;
    }
  }
  return count;
}

/**
 * 测量任意音频来源。
 *
 * @param source 音频来源
 * @param chunkSamples 读取块大小
 * @param onProgress 进度回调
 * @returns 测量结果
 * @throws AudioLensError 读取或测量失败
 */
export async function measureAudioSource(
  source: AudioSource,
  chunkSamples = 96000,
  onProgress?: (processed: number, total: number) => void,
  onChunk?: (channels: Float32Array[]) => void,
): Promise<MeasurementResult> {
  const meta = source.meta;
  const session = new StreamingMeasurement(meta.sampleRate, meta.channels, meta.totalSamples);
  const chunk = Math.max(1024, Math.round(chunkSamples));
  for (let start = 0; start < meta.totalSamples; start += chunk) {
    const samples = await source.read(start, chunk);
    if (samples.length === 0) {
      break;
    }
    session.push(samples);
    onChunk?.(samples);
    onProgress?.(Math.min(meta.totalSamples, start + (samples[0]?.length ?? 0)), meta.totalSamples);
  }
  return session.finish();
}
