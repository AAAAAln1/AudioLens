/**
 * 分块压缩阶段：多段压缩与向上压缩（含前瞻与立体声联动）。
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
import type { DynamicsSettings } from "../dynamics";
import {
  concat,
  readChannels,
  readFilterStates,
  readStateMatrix,
  runSections,
  writeFilterStates,
  writeStateMatrix,
  type FilterState,
} from "./dynamic-state";

/** 压缩阶段（多段与向上）。 */
export class CompressorStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId: string;
  private readonly sectionsByBand: BiquadCoefficients[][];
  private readonly bandCount: number;
  private readonly attackCoef: number;
  private readonly releaseCoef: number;
  private readonly ratioFactor: number;
  private readonly lookup: number;
  private readonly gainTable: Float64Array;
  private held: Float32Array[] = [];

  /**
   * @param settings 设置
   * @param sampleRate 采样率
   * @param channels 声道数
   * @param scale 峰值缩放（由预分析给出）
   * @param moduleId 模块 ID
   */
  constructor(
    private readonly settings: DynamicsSettings,
    sampleRate: number,
    private readonly channels: number,
    private readonly scale: number,
    moduleId: string,
  ) {
    this.moduleId = moduleId;
    this.bandCount = settings.bandCount === 1 ? 1 : 4;
    this.attackCoef = Math.exp(-1 / Math.max(1, settings.attackSamples));
    this.releaseCoef = Math.exp(-1 / Math.max(1, settings.releaseSamples));
    this.ratioFactor = 1 - 1 / Math.max(1, settings.ratio);
    this.lookup = Math.max(0, settings.lookaheadSamples);
    const maxGainDb = Math.max(0, settings.maxBoostDb);
    this.gainTable = new Float64Array(Math.ceil(maxGainDb * 100) + 2);
    for (let index = 0; index < this.gainTable.length; index += 1) {
      this.gainTable[index] = Math.pow(10, index / 100 / 20);
    }
    this.sectionsByBand = [];
    for (let bandIndex = 0; bandIndex < this.bandCount; bandIndex += 1) {
      this.sectionsByBand.push(this.bandCount === 1 ? [] : bandFilters(sampleRate, settings, bandIndex));
    }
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
    const filterStates = readFilterStates(data.filterStates, this.channels, this.sectionsByBand);
    const envelopes = readStateMatrix(data.envelopes, this.bandCount, this.channels);
    const smoothed = readStateMatrix(data.smoothed, this.bandCount, this.channels);
    this.held = Array.isArray(data.held) ? readChannels(data.held) : this.held;
    const merged = input.map((channel, c) => {
      const held = this.held[c];
      return held?.length ? concat(held, channel) : channel;
    });
    const available = merged[0]?.length ?? 0;
    const count = Math.max(0, available - this.lookup);
    const output = this.render(merged, count, available, filterStates, envelopes, smoothed);
    this.held = merged.map((channel) => channel.slice(count));
    return {
      output,
      state: createStageState(this.moduleId, {
        filterStates: writeFilterStates(filterStates),
        envelopes: writeStateMatrix(envelopes),
        smoothed: writeStateMatrix(smoothed),
        held: this.held,
      }),
      warnings: this.scale < 1 ? ["DYNAMICS_SUM_OVER"] : [],
    };
  }

  /**
   * 输入结束：处理保留的前瞻样本。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    const held = Array.isArray(data.held) ? readChannels(data.held) : [];
    if (this.lookup <= 0 || held.length === 0 || (held[0]?.length ?? 0) === 0) {
      const empty = Array.from({ length: this.channels }, () => new Float32Array(0));
      return { output: empty, state: createStageState(this.moduleId, {}), warnings: [] };
    }
    const filterStates = readFilterStates(data.filterStates, this.channels, this.sectionsByBand);
    const envelopes = readStateMatrix(data.envelopes, this.bandCount, this.channels);
    const smoothed = readStateMatrix(data.smoothed, this.bandCount, this.channels);
    const available = held[0]?.length ?? 0;
    const output = this.render(held, available, available, filterStates, envelopes, smoothed);
    return {
      output,
      state: createStageState(this.moduleId, {
        filterStates: writeFilterStates(filterStates),
        envelopes: writeStateMatrix(envelopes),
        smoothed: writeStateMatrix(smoothed),
        held: [],
      }),
      warnings: this.scale < 1 ? ["DYNAMICS_SUM_OVER"] : [],
    };
  }

  /**
   * 渲染一段多段压缩。
   *
   * @param merged 输入（含历史与前瞻）
   * @param count 可输出长度
   * @param available 可用长度
   * @param filterStates 滤波状态
   * @param envelopes 包络
   * @param smoothed 平滑增益
   * @returns 输出
   */
  private render(
    merged: Float32Array[],
    count: number,
    available: number,
    filterStates: FilterState,
    envelopes: Float64Array[],
    smoothed: Float64Array[],
  ): Float32Array[] {
    const output = Array.from({ length: this.channels }, () => new Float32Array(count));
    if (this.bandCount === 1) {
      // 单频段只读输入，缺失声道仍按静音参与包络更新。
      const band = output.map((_, c) => merged[c] ?? new Float32Array(0));
      this.compress(
        band,
        available,
        count,
        envelopes[0] ?? new Float64Array(this.channels),
        smoothed[0] ?? new Float64Array(this.channels),
        output,
      );
      return output;
    }
    // 滤波状态推进到前瞻区末尾，累加器只需覆盖可输出部分。
    const bandBuffer = Array.from({ length: this.channels }, () => new Float32Array(available));
    const sums = Array.from({ length: this.channels }, () => new Float64Array(count));
    for (let bandIndex = 0; bandIndex < this.bandCount; bandIndex += 1) {
      const sections = this.sectionsByBand[bandIndex] ?? [];
      const bandFilterStates = filterStates[bandIndex] ?? [];
      for (let c = 0; c < this.channels; c += 1) {
        const target = bandBuffer[c];
        const source = merged[c];
        if (!target || !source) {
          continue;
        }
        if (source.length < available) {
          target.fill(0, source.length);
        }
        target.set(source.length > available ? source.subarray(0, available) : source);
        runSections(target, sections, bandFilterStates[c] ?? []);
      }
      this.compress(
        bandBuffer,
        available,
        count,
        envelopes[bandIndex] ?? new Float64Array(this.channels),
        smoothed[bandIndex] ?? new Float64Array(this.channels),
        sums,
      );
    }
    for (let c = 0; c < this.channels; c += 1) {
      const target = output[c];
      const accumulator = sums[c];
      if (!target || !accumulator) {
        continue;
      }
      for (let i = 0; i < count; i += 1) {
        target[i] = (accumulator[i] ?? 0) * this.scale;
      }
    }
    return output;
  }

  /**
   * 单频段压缩。
   *
   * @param band 频段缓冲
   * @param available 可用长度
   * @param count 可输出长度
   * @param envelopes 包络
   * @param smoothed 平滑增益
   * @param sums 累加器
   */
  private compress(
    band: Float32Array[],
    available: number,
    count: number,
    envelopes: Float64Array,
    smoothed: Float64Array,
    sums: Float64Array[] | Float32Array[],
  ): void {
    const { stereoLink, thresholdDb, maxBoostDb } = this.settings;
    for (let i = 0; i < count; i += 1) {
      const detectorIndex = Math.min(available - 1, i + this.lookup);
      let sharedEnvelope = 0;
      for (let c = 0; c < this.channels; c += 1) {
        const channel = band[c];
        if (!channel) {
          continue;
        }
        const detector = Math.abs(channel[detectorIndex] ?? 0);
        let envelope = envelopes[c] ?? 0;
        if (detector <= envelope) {
          envelope = Math.max(detector, envelope * this.releaseCoef);
        } else {
          envelope = this.attackCoef * envelope + (1 - this.attackCoef) * detector;
        }
        envelopes[c] = envelope;
        sharedEnvelope = Math.max(sharedEnvelope, envelope);
      }
      // 联动只共享目标增益，恢复的各声道平滑状态可能不同。
      let gainDb = 0;
      for (let c = 0; c < this.channels; c += 1) {
        if (stereoLink) {
          envelopes[c] = sharedEnvelope;
        }
        if (!stereoLink || c === 0) {
          const envelopeDb = 20 * Math.log10(Math.max(envelopes[c] ?? 0, 1e-6));
          gainDb = envelopeDb < thresholdDb ? Math.min(maxBoostDb, (thresholdDb - envelopeDb) * this.ratioFactor) : 0;
        }
        const previous = smoothed[c] ?? 0;
        const next = this.attackCoef * previous + (1 - this.attackCoef) * gainDb;
        smoothed[c] = next;
        const channel = band[c];
        const accumulator = sums[c];
        if (channel && accumulator) {
          const gainIndex = next <= 0 ? 0 : Math.min(this.gainTable.length - 1, Math.round(next * 100));
          const sample = (channel[i] ?? 0) * (this.gainTable[gainIndex] ?? 1);
          // 保留初始正零加法，单频段缩放后才舍入到 Float32。
          accumulator[i] = this.bandCount === 1 ? (0 + sample) * this.scale : (accumulator[i] ?? 0) + sample;
        }
      }
    }
  }
}

/**
 * 生成频段滤波级联。
 *
 * @param sampleRate 采样率
 * @param settings 设置
 * @param bandIndex 频段
 * @returns 系数
 */
function bandFilters(sampleRate: number, settings: DynamicsSettings, bandIndex: number): BiquadCoefficients[] {
  const first = settings.crossoverHz[0] ?? 200;
  const second = settings.crossoverHz[1] ?? 2000;
  const third = settings.crossoverHz[2] ?? 8000;
  const low = (frequency: number): BiquadCoefficients[] => [
    lowPass(sampleRate, frequency, 0.7071),
    lowPass(sampleRate, frequency, 0.7071),
  ];
  const high = (frequency: number): BiquadCoefficients[] => [
    highPass(sampleRate, frequency, 0.7071),
    highPass(sampleRate, frequency, 0.7071),
  ];
  if (bandIndex === 0) {
    return low(first);
  }
  if (bandIndex === 1) {
    return [...high(first), ...low(second)];
  }
  if (bandIndex === 2) {
    return [...high(second), ...low(third)];
  }
  return high(third);
}
