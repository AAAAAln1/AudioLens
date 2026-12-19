/**
 * 分块动态 EQ 阶段。
 */
import { bandPass, peakingTerms, type BiquadCoefficients } from "../../dsp/biquad";
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import type { DynamicEqBandSettings } from "../dynamic-eq";
import { readStateMatrix, writeStateMatrix } from "./dynamic-state";

/** 动态 EQ 阶段。 */
export class DynamicEqStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "dynamic-eq";
  private readonly attack: number[];
  private readonly release: number[];
  private readonly detectors: BiquadCoefficients[];
  private readonly terms: Array<{ alpha: number; negTwoCos: number }>;

  /**
   * @param bands 频段
   * @param sampleRate 采样率
   * @param channels 声道数
   */
  constructor(
    private readonly bands: readonly DynamicEqBandSettings[],
    sampleRate: number,
    private readonly channels: number,
  ) {
    this.attack = bands.map((band) => Math.exp(-1 / Math.max(1, band.attackSamples)));
    this.release = bands.map((band) => Math.exp(-1 / Math.max(1, band.releaseSamples)));
    this.detectors = bands.map((band) => bandPass(sampleRate, safeFrequency(band.sidechainHz, sampleRate), band.q));
    this.terms = bands.map((band) => peakingTerms(sampleRate, safeFrequency(band.frequencyHz, sampleRate), band.q));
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
    const states = readStateMatrix(data.states, this.channels * this.bands.length, 6);
    const triggers = Array.isArray(data.triggers) ? (data.triggers as number[]) : [];
    const maxSeen = Array.isArray(data.maxSeen) ? (data.maxSeen as number[]) : [];
    let working = input.map((channel) => channel.slice());
    const warnings: string[] = [];
    for (let bandIndex = 0; bandIndex < this.bands.length; bandIndex += 1) {
      const band = this.bands[bandIndex];
      const detector = this.detectors[bandIndex];
      const terms = this.terms[bandIndex];
      if (!band || !detector || !terms) {
        continue;
      }
      const attack = this.attack[bandIndex] ?? 0;
      const release = this.release[bandIndex] ?? 0;
      // 在线性域判定未触发与满衰减区间，仅在过渡区计算对数和指数。
      const threshold = Math.pow(10, band.thresholdDb / 20);
      const depth = Math.max(0, -band.rangeDb);
      const slope = 1 - 1 / Math.max(1, band.ratio);
      const limit = slope > 0 ? threshold * Math.pow(10, depth / (20 * slope)) : Infinity;
      const floor = Math.pow(10, -depth / 40);
      let bandTriggers = triggers[bandIndex] ?? 0;
      let bandMax = maxSeen[bandIndex] ?? 0;
      working = working.map((channel, c) => {
        const stateIndex = bandIndex * this.channels + c;
        const channelState = states[stateIndex] ?? new Float64Array(6);
        let d1 = channelState[0] ?? 0;
        let d2 = channelState[1] ?? 0;
        let s1 = channelState[2] ?? 0;
        let s2 = channelState[3] ?? 0;
        let envelope = channelState[4] ?? 0;
        const output = new Float32Array(channel.length);
        for (let i = 0; i < channel.length; i += 1) {
          const x0 = channel[i] ?? 0;
          const d0 = detector.b0 * x0 + d1;
          d1 = detector.b1 * x0 - detector.a1 * d0 + d2;
          d2 = detector.b2 * x0 - detector.a2 * d0;
          const detected = Math.abs(Math.fround(d0));
          envelope = detected > envelope ? attack * envelope + (1 - attack) * detected : release * envelope;
          if (envelope > threshold && depth > 0 && slope > 0) {
            const reduction = envelope >= limit ? depth : (20 * Math.log10(envelope) - band.thresholdDb) * slope;
            bandTriggers += 1;
            bandMax = Math.max(bandMax, reduction);
            const a = reduction === depth ? floor : Math.pow(10, -reduction / 40);
            const inv = 1 / (1 + terms.alpha / a);
            const b0 = (1 + terms.alpha * a) * inv;
            const b1 = terms.negTwoCos * inv;
            const b2 = (1 - terms.alpha * a) * inv;
            const a1 = terms.negTwoCos * inv;
            const a2 = (1 - terms.alpha / a) * inv;
            const y0 = b0 * x0 + s1;
            s1 = b1 * x0 - a1 * y0 + s2;
            s2 = b2 * x0 - a2 * y0;
            output[i] = Math.fround(y0);
          } else {
            output[i] = x0;
            s1 = 0;
            s2 = 0;
          }
        }
        channelState[0] = d1;
        channelState[1] = d2;
        channelState[2] = s1;
        channelState[3] = s2;
        channelState[4] = envelope;
        states[stateIndex] = channelState;
        return output;
      });
      triggers[bandIndex] = bandTriggers;
      maxSeen[bandIndex] = bandMax;
      if (bandTriggers > 0) {
        warnings.push(`DYNAMIC_EQ_BAND${bandIndex + 1}_MAX_${bandMax.toFixed(2)}DB`);
      }
    }
    return {
      output: working,
      state: createStageState(this.moduleId, { states: writeStateMatrix(states), triggers, maxSeen }),
      warnings,
    };
  }
}

/**
 * 频率夹紧。
 *
 * @param frequency 频率
 * @param sampleRate 采样率
 * @returns 安全频率
 */
function safeFrequency(frequency: number, sampleRate: number): number {
  return Math.max(20, Math.min(frequency, sampleRate / 2 - 100));
}
