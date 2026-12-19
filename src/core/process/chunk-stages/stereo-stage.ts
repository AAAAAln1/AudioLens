/**
 * 分块立体声宽度阶段：三段分频、宽度缩放与相关度守卫。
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
import type { StereoWidthSettings } from "../stereo-width";
import { readFilterStates, runSections, writeFilterStates } from "./dynamic-state";

/** 立体声宽度阶段。 */
export class StereoWidthStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "stereo-width";
  private readonly sections: BiquadCoefficients[][];
  private readonly correlationBefore: number;
  private readonly guardActive: boolean;
  private readonly lowGain: number;
  private readonly midGain: number;
  private readonly highGain: number;
  private readonly lowBlend: number;
  private readonly highBlend: number;

  /**
   * @param settings 设置
   * @param sampleRate 采样率
   * @param channels 声道数
   * @param correlationBefore 处理前相关度（预分析）
   */
  constructor(
    private readonly settings: StereoWidthSettings,
    sampleRate: number,
    private readonly channels: number,
    correlationBefore: number,
  ) {
    const lowSplit = settings.monoBelowHz > 0 ? Math.min(settings.monoBelowHz, sampleRate / 2 - 200) : 120;
    const highSplit = Math.min(4000, sampleRate / 2 - 500);
    this.lowBlend = 1 - Math.exp((-2 * Math.PI * lowSplit) / sampleRate);
    this.highBlend = 1 - Math.exp((-2 * Math.PI * highSplit) / sampleRate);
    this.sections = [
      [lowPass(sampleRate, lowSplit, 0.7071), lowPass(sampleRate, lowSplit, 0.7071)],
      [highPass(sampleRate, lowSplit, 0.7071), highPass(sampleRate, lowSplit, 0.7071)],
      [lowPass(sampleRate, highSplit, 0.7071), lowPass(sampleRate, highSplit, 0.7071)],
      [highPass(sampleRate, highSplit, 0.7071), highPass(sampleRate, highSplit, 0.7071)],
    ];
    this.correlationBefore = correlationBefore;
    const width = Math.max(0, Math.min(200, settings.widthPercent)) / 100;
    this.guardActive = settings.correlationGuard && correlationBefore < 0.3;
    const gain = (percent: number): number => Math.min(this.guardActive ? 1 : Infinity, (percent / 100) * width);
    this.lowGain = settings.monoBelowHz > 0 ? 0 : gain(settings.lowWidthPercent);
    this.midGain = gain(settings.midWidthPercent);
    this.highGain = gain(settings.highWidthPercent);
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
    if (!this.settings.enabled || this.channels < 2) {
      return {
        output: input.map((channel) => channel.slice()),
        state: createStageState(this.moduleId, {}),
        warnings: this.settings.enabled && this.channels < 2 ? ["STEREO_MONO_BYPASS"] : [],
      };
    }
    const data = readStageData(state, this.moduleId);
    const filterStates = readFilterStates(data.filterStates, this.channels, this.sections);
    const left = input[0];
    const right = input[1];
    if (!left || !right) {
      return {
        output: input.map((channel) => channel.slice()),
        state: createStageState(this.moduleId, { filterStates: writeFilterStates(filterStates) }),
        warnings: ["STEREO_MONO_BYPASS"],
      };
    }
    if (this.settings.monoBelowHz === 0) {
      // 只对侧声道做互补分频，三段等宽时完整重建，折叠到单声道时中置不变。
      let low = Number(data.low ?? 0);
      let lowMid = Number(data.lowMid ?? 0);
      const l = new Float32Array(left.length);
      const r = new Float32Array(right.length);
      for (let i = 0; i < left.length; i += 1) {
        const side = ((left[i] ?? 0) - (right[i] ?? 0)) * 0.5;
        low += this.lowBlend * (side - low);
        lowMid += this.highBlend * (side - lowMid);
        const delta =
          low * (this.lowGain - 1) + (lowMid - low) * (this.midGain - 1) + (side - lowMid) * (this.highGain - 1);
        l[i] = (left[i] ?? 0) + delta;
        r[i] = (right[i] ?? 0) - delta;
      }
      const stats = readStats(data.stats);
      accumulateStats(stats, l, r);
      return {
        output: [l, r],
        state: createStageState(this.moduleId, { low, lowMid, stats }),
        warnings: this.guardActive ? ["STEREO_CORRELATION_GUARD"] : [],
      };
    }
    const lowLeft = filterCopy(left, this.sections[0] ?? [], filterStates[0]?.[0] ?? []);
    const lowRight = filterCopy(right, this.sections[0] ?? [], filterStates[0]?.[1] ?? []);
    const midLeftLow = filterCopy(left, this.sections[1] ?? [], filterStates[1]?.[0] ?? []);
    const midRightLow = filterCopy(right, this.sections[1] ?? [], filterStates[1]?.[1] ?? []);
    const midLeft = filterCopy(midLeftLow, this.sections[2] ?? [], filterStates[2]?.[0] ?? []);
    const midRight = filterCopy(midRightLow, this.sections[2] ?? [], filterStates[2]?.[1] ?? []);
    const highLeft = filterCopy(left, this.sections[3] ?? [], filterStates[3]?.[0] ?? []);
    const highRight = filterCopy(right, this.sections[3] ?? [], filterStates[3]?.[1] ?? []);
    const outputLeft = new Float32Array(left.length);
    const outputRight = new Float32Array(right.length);
    for (let i = 0; i < left.length; i += 1) {
      const low = widen(lowLeft[i] ?? 0, lowRight[i] ?? 0, this.lowGain);
      const mid = widen(midLeft[i] ?? 0, midRight[i] ?? 0, this.midGain);
      const high = widen(highLeft[i] ?? 0, highRight[i] ?? 0, this.highGain);
      outputLeft[i] = low[0] + mid[0] + high[0];
      outputRight[i] = low[1] + mid[1] + high[1];
    }
    const stats = readStats(data.stats);
    accumulateStats(stats, outputLeft, outputRight);
    const warnings: string[] = [];
    if (this.guardActive) {
      warnings.push("STEREO_CORRELATION_GUARD");
    }
    return {
      output: [outputLeft, outputRight],
      state: createStageState(this.moduleId, {
        filterStates: writeFilterStates(filterStates),
        stats: { ...stats },
      }),
      warnings,
    };
  }

  /**
   * 输入结束：比较处理后相关度。
   *
   * @param state 状态
   * @returns 空输出与最终警告
   */
  flush(state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    const stats = readStats(data.stats);
    const after = correlationFromStats(stats);
    const warnings = after < this.correlationBefore - 0.05 ? ["STEREO_CORRELATION_DROP"] : [];
    return {
      output: Array.from({ length: this.channels }, () => new Float32Array(0)),
      state: createStageState(this.moduleId, { stats: { ...stats } }),
      warnings,
    };
  }
}

/**
 * 读取相关度统计。
 *
 * @param raw 原始值
 * @returns 统计
 */
function readStats(raw: unknown): {
  count: number;
  sumLeft: number;
  sumRight: number;
  sumLeftSquares: number;
  sumRightSquares: number;
  sumProduct: number;
} {
  const record = (raw ?? {}) as Record<string, number>;
  return {
    count: record.count ?? 0,
    sumLeft: record.sumLeft ?? 0,
    sumRight: record.sumRight ?? 0,
    sumLeftSquares: record.sumLeftSquares ?? 0,
    sumRightSquares: record.sumRightSquares ?? 0,
    sumProduct: record.sumProduct ?? 0,
  };
}

/**
 * 累加相关度统计。
 *
 * @param stats 统计
 * @param left 左
 * @param right 右
 */
function accumulateStats(stats: ReturnType<typeof readStats>, left: Float32Array, right: Float32Array): void {
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    stats.sumLeft += l;
    stats.sumRight += r;
    stats.sumLeftSquares += l * l;
    stats.sumRightSquares += r * r;
    stats.sumProduct += l * r;
  }
  stats.count += left.length;
}

/**
 * 由统计计算相关度。
 *
 * @param stats 统计
 * @returns 相关度
 */
function correlationFromStats(stats: ReturnType<typeof readStats>): number {
  const count = Math.max(1, stats.count);
  const meanLeft = stats.sumLeft / count;
  const meanRight = stats.sumRight / count;
  const covariance = stats.sumProduct - count * meanLeft * meanRight;
  const varianceLeft = stats.sumLeftSquares - count * meanLeft * meanLeft;
  const varianceRight = stats.sumRightSquares - count * meanRight * meanRight;
  if (varianceLeft <= 0 || varianceRight <= 0) {
    return 1;
  }
  return Math.max(-1, Math.min(1, covariance / Math.sqrt(varianceLeft * varianceRight)));
}

/**
 * 宽度应用。
 *
 * @param left 左
 * @param right 右
 * @param gain 增益
 * @returns [左, 右]
 */
function widen(left: number, right: number, gain: number): [number, number] {
  const mid = (left + right) / 2;
  const side = ((left - right) / 2) * gain;
  return [mid + side, mid - side];
}

/**
 * 复制并级联滤波。
 *
 * @param input 输入
 * @param sections 系数
 * @param states 状态
 * @returns 输出
 */
function filterCopy(
  input: Float32Array,
  sections: readonly BiquadCoefficients[],
  states: Array<{ z1: number; z2: number }> | undefined,
): Float32Array {
  const output = input.slice();
  runSections(output, sections, states ?? []);
  return output;
}
