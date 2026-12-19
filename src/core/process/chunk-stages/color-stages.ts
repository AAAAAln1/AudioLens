/**
 * 分块色彩阶段：De-esser、瞬态整形、饱和。
 */
import { highPass, lowPass, type BiquadCoefficients } from "../../dsp/biquad";
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import type { DeEsserSettings } from "../de-esser";
import type { SaturationSettings } from "../saturation";
import type { TransientSettings } from "../transient";
import { concat, readChannels, readStateMatrix, writeStateMatrix } from "./dynamic-state";

/** De-esser 阶段。 */
export class DeEsserStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "de-esser";
  private readonly highPassCoefficients: BiquadCoefficients;
  private readonly lowPassCoefficients: BiquadCoefficients;
  private readonly attack: number;
  private readonly release: number;

  /**
   * @param settings 设置
   * @param sampleRate 采样率
   * @param channels 声道数
   */
  constructor(
    private readonly settings: DeEsserSettings,
    sampleRate: number,
    private readonly channels: number,
  ) {
    const lowCut = Math.max(2000, Math.min(4000, settings.frequencyHz / 2));
    const highCut = Math.min(sampleRate / 2 - 100, Math.max(6000, settings.frequencyHz * 1.7));
    this.highPassCoefficients = highPass(sampleRate, lowCut, settings.q);
    this.lowPassCoefficients = lowPass(sampleRate, highCut, settings.q);
    this.attack = Math.exp(-1 / Math.max(1, settings.attackSamples));
    this.release = Math.exp(-1 / Math.max(1, settings.releaseSamples));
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
    if (!this.settings.enabled) {
      return {
        output: input.map((channel) => channel.slice()),
        state: createStageState(this.moduleId, {}),
        warnings: [],
      };
    }
    const data = readStageData(state, this.moduleId);
    const states = readStateMatrix(data.states, this.channels, 5);
    let triggers = typeof data.triggers === "number" ? data.triggers : 0;
    let maxSeen = typeof data.maxSeen === "number" ? data.maxSeen : 0;
    const maxReduction = Math.max(0, -this.settings.rangeDb);
    const threshold = Math.pow(10, this.settings.thresholdDb / 20);
    const limit = threshold * Math.pow(10, (1.5 * maxReduction) / 20);
    const minGain = Math.pow(10, -maxReduction / 20);
    const output = input.map((channel, c) => {
      const channelState = states[c] ?? new Float64Array(5);
      let z1h = channelState[0] ?? 0;
      let z2h = channelState[1] ?? 0;
      let z1l = channelState[2] ?? 0;
      let z2l = channelState[3] ?? 0;
      let envelope = channelState[4] ?? 0;
      const result = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) {
        const x = channel[i] ?? 0;
        const yHigh = this.highPassCoefficients.b0 * x + z1h;
        z1h = this.highPassCoefficients.b1 * x - this.highPassCoefficients.a1 * yHigh + z2h;
        z2h = this.highPassCoefficients.b2 * x - this.highPassCoefficients.a2 * yHigh;
        const band = this.lowPassCoefficients.b0 * Math.fround(yHigh) + z1l;
        z1l = this.lowPassCoefficients.b1 * Math.fround(yHigh) - this.lowPassCoefficients.a1 * band + z2l;
        z2l = this.lowPassCoefficients.b2 * Math.fround(yHigh) - this.lowPassCoefficients.a2 * band;
        const detector = Math.abs(Math.fround(band));
        envelope =
          detector > envelope ? this.attack * envelope + (1 - this.attack) * detector : this.release * envelope;
        if (envelope <= threshold || maxReduction === 0) {
          result[i] = x;
          continue;
        }
        const reduction =
          envelope >= limit ? maxReduction : (20 * Math.log10(envelope) - this.settings.thresholdDb) * (1 - 1 / 3);
        triggers += 1;
        maxSeen = Math.max(maxSeen, reduction);
        const gain = reduction === maxReduction ? minGain : Math.pow(10, -reduction / 20);
        const bandValue = Math.fround(band);
        if (this.settings.mode === "split") {
          result[i] = x - bandValue + bandValue * gain;
        } else {
          result[i] = x * gain;
        }
      }
      channelState[0] = z1h;
      channelState[1] = z2h;
      channelState[2] = z1l;
      channelState[3] = z2l;
      channelState[4] = envelope;
      states[c] = channelState;
      return result;
    });
    return {
      output,
      state: createStageState(this.moduleId, { states: writeStateMatrix(states), triggers, maxSeen }),
      warnings: triggers > 0 ? [`DE_ESSER_MAX_${maxSeen.toFixed(2)}DB`] : [],
    };
  }
}

/** 瞬态整形阶段。 */
export class TransientStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "transient";
  private readonly attackDb: number;
  private readonly sustainDb: number;
  private readonly fast: number;
  private readonly slow: number;
  private readonly sensitivity: number;

  /**
   * @param settings 设置
   * @param channels 声道数
   * @param scale 峰值限制缩放（预分析提供）
   */
  constructor(
    private readonly settings: TransientSettings,
    private readonly channels: number,
    private readonly scale: number,
  ) {
    this.attackDb = Math.max(-6, Math.min(6, settings.attackDb));
    this.sustainDb = Math.max(-6, Math.min(6, settings.sustainDb));
    this.fast = Math.exp(-1 / Math.max(1, settings.fastSamples));
    this.slow = Math.exp(-1 / Math.max(1, settings.slowSamples));
    this.sensitivity = Math.max(0, Math.min(1, settings.sensitivity));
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
    if (!this.settings.enabled || (this.attackDb === 0 && this.sustainDb === 0)) {
      return {
        output: input.map((channel) => channel.slice()),
        state: createStageState(this.moduleId, {}),
        warnings: [],
      };
    }
    const data = readStageData(state, this.moduleId);
    // 左右声道共享连续包络，避免硬切增益产生杂音和声像跳动。
    let fast = Number(data.fast ?? 0);
    let slow = Number(data.slow ?? 0);
    let weight = Number(data.weight ?? 0);
    const output = input.map((channel) => new Float32Array(channel.length));
    const threshold = 1 + 0.85 * (1 - this.sensitivity);
    const release = this.slow;
    const attackGain = Math.pow(10, this.attackDb / 20) * this.scale;
    const sustainGain = Math.pow(10, this.sustainDb / 20) * this.scale;
    for (let i = 0; i < (input[0]?.length ?? 0); i += 1) {
      let magnitude = 0;
      for (let c = 0; c < this.channels; c += 1) {
        magnitude = Math.max(magnitude, Math.abs(input[c]?.[i] ?? 0));
      }
      fast += (magnitude - fast) * (1 - this.fast);
      slow += (magnitude - slow) * (1 - this.slow);
      const target = Math.max(0, Math.min(1, (fast / Math.max(slow, 1e-6) - threshold) * 1.5));
      weight += (target - weight) * (1 - (target > weight ? this.fast : release));
      const gain = sustainGain + (attackGain - sustainGain) * weight;
      for (let c = 0; c < this.channels; c += 1) {
        const channel = output[c];
        if (channel) channel[i] = (input[c]?.[i] ?? 0) * gain;
      }
    }
    return {
      output,
      state: createStageState(this.moduleId, { fast, slow, weight }),
      warnings: this.scale < 1 ? ["TRANSIENT_PEAK_LIMITED"] : [],
    };
  }
}

/** 饱和阶段。 */
export class SaturationStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "saturation";
  private readonly drive: number;
  private readonly mix: number;
  private readonly factor: number;
  private held: Float32Array[] = [];

  /**
   * @param settings 设置
   * @param channels 声道数
   * @param scale 峰值限制缩放（预分析提供）
   */
  constructor(
    private readonly settings: SaturationSettings,
    private readonly channels: number,
    private readonly scale: number,
  ) {
    this.drive = Math.pow(10, Math.max(0, Math.min(12, settings.driveDb)) / 20);
    this.mix = Math.max(0, Math.min(1, settings.mix));
    this.factor = settings.oversampling === 4 ? 4 : settings.oversampling === 2 ? 2 : 1;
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
    if (!this.settings.enabled || this.mix <= 0) {
      return {
        output: input.map((channel) => channel.slice()),
        state: createStageState(this.moduleId, {}),
        warnings: [],
      };
    }
    const data = readStageData(state, this.moduleId);
    const states = readStateMatrix(data.states, this.channels, 2);
    this.held = Array.isArray(data.held) ? readChannels(data.held) : this.held;
    const merged = input.map((channel, c) => {
      const held = this.held[c] ?? new Float32Array(0);
      return held.length > 0 ? concat(held, channel) : channel.slice();
    });
    const count = Math.max(0, (merged[0]?.length ?? 0) - 1);
    const output = Array.from({ length: this.channels }, () => new Float32Array(count));
    for (let c = 0; c < this.channels; c += 1) {
      const channel = merged[c] ?? new Float32Array(0);
      const channelState = states[c] ?? new Float64Array(2);
      let previousInput = channelState[0] ?? 0;
      let previousOutput = channelState[1] ?? 0;
      for (let i = 0; i < count; i += 1) {
        const current = channel[i] ?? 0;
        const next = channel[Math.min(channel.length - 1, i + 1)] ?? current;
        const wet = this.shapeBlock(current, next);
        const mixed = current * (1 - this.mix) + wet * this.mix;
        const blocked = mixed - previousInput + 0.995 * previousOutput;
        previousInput = mixed;
        previousOutput = blocked;
        (output[c] as Float32Array)[i] = blocked * this.scale;
      }
      channelState[0] = previousInput;
      channelState[1] = previousOutput;
      states[c] = channelState;
    }
    this.held = merged.map((channel) => channel.slice(count));
    return {
      output,
      state: createStageState(this.moduleId, { states: writeStateMatrix(states), held: this.held }),
      warnings: this.scale < 1 ? ["SATURATION_PEAK_LIMITED"] : [],
    };
  }

  /**
   * 输入结束：输出保留的最后一个样本。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    const states = readStateMatrix(data.states, this.channels, 2);
    const held = Array.isArray(data.held) ? readChannels(data.held) : [];
    const output = Array.from(
      { length: this.channels },
      (_, c) => new Float32Array((held[c]?.length ?? 0) > 0 ? 1 : 0),
    );
    for (let c = 0; c < this.channels; c += 1) {
      const channel = held[c] ?? new Float32Array(0);
      if (channel.length === 0) {
        continue;
      }
      const current = channel[channel.length - 1] ?? 0;
      const wet = this.shapeBlock(current, current);
      const mixed = current * (1 - this.mix) + wet * this.mix;
      const channelState = states[c] ?? new Float64Array(2);
      const blocked = mixed - (channelState[0] ?? 0) + 0.995 * (channelState[1] ?? 0);
      (output[c] as Float32Array)[0] = blocked * this.scale;
    }
    return {
      output,
      state: createStageState(this.moduleId, { states: writeStateMatrix(states), held: [] }),
      warnings: this.scale < 1 ? ["SATURATION_PEAK_LIMITED"] : [],
    };
  }

  /**
   * 过采样波形整形。
   *
   * @param current 当前样本
   * @param next 下一样本
   * @returns 湿信号
   */
  private shapeBlock(current: number, next: number): number {
    if (this.factor === 1) {
      return Math.fround(shape(current * this.drive, this.settings.type));
    }
    let sum = 0;
    for (let sub = 0; sub < this.factor; sub += 1) {
      const fraction = sub / this.factor;
      const value = current + (next - current) * fraction;
      sum += shape(value * this.drive, this.settings.type);
    }
    return sum / this.factor;
  }
}

/** tanh 查表（与 saturation.ts 一致）。 */
const TANH_MAX = 6;
const TANH_TABLE_SIZE = 4096;
const TANH_STEP = TANH_MAX / TANH_TABLE_SIZE;
const TANH_TABLE: Float64Array = (() => {
  const table = new Float64Array(TANH_TABLE_SIZE + 1);
  for (let index = 0; index <= TANH_TABLE_SIZE; index += 1) {
    table[index] = Math.tanh(index * TANH_STEP);
  }
  return table;
})();

/**
 * 快速 tanh。
 *
 * @param value 输入
 * @returns 近似值
 */
function fastTanh(value: number): number {
  const magnitude = Math.abs(value);
  if (magnitude >= TANH_MAX) {
    const edge = TANH_TABLE[TANH_TABLE_SIZE] ?? 0;
    return value < 0 ? -edge : edge;
  }
  const position = magnitude / TANH_STEP;
  const index = Math.floor(position);
  const fraction = position - index;
  const low = TANH_TABLE[index] ?? 0;
  const high = TANH_TABLE[index + 1] ?? low;
  const approximated = low + (high - low) * fraction;
  return value < 0 ? -approximated : approximated;
}

/**
 * 波形整形。
 *
 * @param value 输入
 * @param type 类型
 * @returns 输出
 */
function shape(value: number, type: SaturationSettings["type"]): number {
  if (type === "tube") {
    return fastTanh(value) + 0.15 * fastTanh(2 * value);
  }
  if (type === "tape") {
    return fastTanh(value * 0.8) + 0.1 * value;
  }
  return fastTanh(value);
}
