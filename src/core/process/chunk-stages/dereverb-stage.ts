/**
 * 分块频域阶段：去混响（spectral/coherence）。
 */
import { hann } from "../../dsp/fft";
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import { FRAME, HOP, OlaBuffer, emptyChannels, mergeChannels, mergeOutput, SpectralFrame } from "./ola";

/** 去混响设置。 */
export interface DereverbPlan {
  /** 是否启用。 */
  readonly enabled: boolean;
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
  /** 衰减偏好 0–1。 */
  readonly decayBias: number;
  /** 早期反射保留采样数。 */
  readonly earlyPreserveSamples: number;
  /** 模式。 */
  readonly mode: "spectral" | "coherence";
}

/** 去混响阶段。 */
export class DereverbStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "dereverb";
  private readonly window = hann(FRAME);
  private readonly ola: OlaBuffer;
  private readonly frame = new SpectralFrame();
  private readonly previousMagnitude = new Float64Array(FRAME / 2 + 1);
  private buffer: Float32Array[] = [];
  private bufferStart = 0;
  private frameIndex = 0;
  private previousFlux = 0;
  private appliedMax = 0;
  private earlyPreservedFrames = 0;
  private mode: "spectral" | "coherence";

  /**
   * @param plan 设置
   * @param channels 声道数
   * @param totalSamples 总采样数
   */
  constructor(
    private readonly plan: DereverbPlan,
    private readonly channels: number,
    private readonly totalSamples: number,
  ) {
    this.ola = new OlaBuffer(channels, totalSamples);
    this.mode = plan.mode === "coherence" && channels < 2 ? "spectral" : plan.mode;
  }

  /**
   * 处理一块。
   *
   * @param input 输入
   * @param ctx 上下文
   * @param state 状态
   * @returns 输出
   */
  push(input: Float32Array[], _ctx: StageContext, state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    this.frameIndex = typeof data.frameIndex === "number" ? data.frameIndex : this.frameIndex;
    this.bufferStart = typeof data.bufferStart === "number" ? data.bufferStart : this.bufferStart;
    this.previousFlux = typeof data.previousFlux === "number" ? data.previousFlux : this.previousFlux;
    this.appliedMax = typeof data.appliedMax === "number" ? data.appliedMax : this.appliedMax;
    this.earlyPreservedFrames =
      typeof data.earlyPreservedFrames === "number" ? data.earlyPreservedFrames : this.earlyPreservedFrames;
    if (Array.isArray(data.previousMagnitude)) {
      this.previousMagnitude.set(data.previousMagnitude as number[]);
    }
    const warnings: string[] = [];
    if (state === null && this.plan.mode === "coherence" && this.channels < 2) {
      warnings.push("DEREVERB_COHERENCE_REQUIRES_STEREO");
    }
    if (this.plan.enabled === false) {
      return { output: input.map((channel) => channel.slice()), state: this.snapshot(), warnings };
    }
    const frameCount = Math.max(0, Math.floor((this.totalSamples - FRAME) / HOP) + 1);
    if (frameCount <= 0) {
      return {
        output: input.map((channel) => channel.slice()),
        state: this.snapshot(),
        warnings: [...warnings, "DEREVERB_SKIPPED_SHORT_INPUT"],
      };
    }
    this.buffer = mergeChannels(this.buffer, input);
    const output: Float32Array[][] = [];
    const maxReduction = Math.max(0, Math.min(12, this.plan.maxReductionDb));
    const decay = 0.55 + 0.35 * Math.max(0, Math.min(1, this.plan.decayBias));
    const earlyFrames = Math.ceil(Math.max(0, this.plan.earlyPreserveSamples) / HOP);
    while (
      this.frameIndex < frameCount &&
      this.frameIndex * HOP + FRAME <= this.bufferStart + (this.buffer[0]?.length ?? 0)
    ) {
      const start = this.frameIndex * HOP - this.bufferStart;
      const restored = this.processFrame(start, maxReduction, decay, earlyFrames);
      this.ola.add(this.frameIndex * HOP, restored, this.window);
      this.frameIndex += 1;
      output.push(this.ola.emit(this.frameIndex * HOP, true, this.buffer, this.bufferStart));
      this.ola.compact(this.frameIndex * HOP);
    }
    const consumed = Math.max(0, (this.frameIndex - 1) * HOP - this.bufferStart);
    this.buffer = this.buffer.map((channel) => channel.slice(Math.min(channel.length, consumed)));
    this.bufferStart += consumed;
    const combined = mergeOutput(output, this.channels);
    const appliedWarnings = this.appliedMax > 0.1 ? [`DEREVERB_MAX_${this.appliedMax.toFixed(2)}DB`] : [];
    return { output: combined, state: this.snapshot(), warnings: [...warnings, ...appliedWarnings] };
  }

  /**
   * 输入结束。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    readStageData(state, this.moduleId);
    const appliedWarnings = this.appliedMax > 0.1 ? [`DEREVERB_MAX_${this.appliedMax.toFixed(2)}DB`] : [];
    return {
      output:
        !this.plan.enabled || this.totalSamples < FRAME
          ? emptyChannels(this.channels)
          : this.ola.emit(this.totalSamples, true, this.buffer, this.bufferStart),
      state: this.snapshot(),
      warnings: appliedWarnings,
    };
  }

  /**
   * 处理一帧。
   *
   * @param start 起始
   * @param maxReduction 最大衰减
   * @param decay 衰减
   * @param earlyFrames 早期帧数
   * @returns 时域帧
   */
  private processFrame(start: number, maxReduction: number, decay: number, earlyFrames: number): Float64Array[] {
    const spectrum = this.frame;
    spectrum.analyze(this.buffer, start, this.window, this.channels);
    const binCount = FRAME / 2 + 1;
    const { mix: magnitudes, gains } = spectrum;
    let flux = 0;
    for (let bin = 0; bin < binCount; bin += 1) {
      const re = spectrum.real[bin] ?? 0;
      const im = spectrum.imag[bin] ?? 0;
      const magnitude = Math.sqrt(re * re + im * im);
      magnitudes[bin] = magnitude;
      flux += Math.max(0, magnitude - (this.previousMagnitude[bin] ?? 0));
    }
    const onset = flux > this.previousFlux * 1.6 && flux > 1e-3;
    this.previousFlux = flux;
    if (onset) this.earlyPreservedFrames = earlyFrames;
    const preserve = this.earlyPreservedFrames > 0;
    if (preserve) this.earlyPreservedFrames -= 1;
    for (let bin = 0; bin < binCount; bin += 1) {
      const magnitude = (magnitudes[bin] ?? 0) + 1e-12;
      const tail = (this.previousMagnitude[bin] ?? 0) * decay;
      let gain = 1;
      if (!preserve) {
        const ratio = tail / magnitude;
        gain = Math.max(0, Math.min(1, 1 - 0.8 * ratio));
      }
      let gainDb = 20 * Math.log10(Math.max(gain, 1e-4));
      gainDb = Math.max(gainDb, -maxReduction);
      const linear = Math.pow(10, gainDb / 20);
      this.appliedMax = Math.max(this.appliedMax, -gainDb);
      gains[bin] = linear;
      this.previousMagnitude[bin] = magnitude;
    }
    return spectrum.restore(this.buffer, start, this.window);
  }

  /**
   * 状态快照。
   *
   * @returns 状态
   */
  private snapshot(): StageState {
    return createStageState(this.moduleId, {
      frameIndex: this.frameIndex,
      bufferStart: this.bufferStart,
      previousFlux: this.previousFlux,
      appliedMax: this.appliedMax,
      earlyPreservedFrames: this.earlyPreservedFrames,
      previousMagnitude: Array.from(this.previousMagnitude),
    });
  }
}
