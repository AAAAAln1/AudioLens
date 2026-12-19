/**
 * 分块阶段（线性/局部）：输入增益与 DC、De-hum、高通/低通、低频单声道化。
 *
 * Declip/De-click 位于 `linear-repair.ts`，此处再导出以保持导入路径稳定。
 * 所有实现与整段算法逐采样一致：IIR 状态跨块延续。
 */
import { highPass, lowPass, peaking, type BiquadCoefficients } from "../../dsp/biquad";
import type { AudioModuleDefinition } from "../../modules/types";
import type { SectionMeasurement } from "../../measure/sections";
import type { AutomationState } from "../automation";
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import { readMatrix, runSections } from "./shared";

/** 自动化曲线描述。 */
export interface AutomationPlan {
  /** 是否启用。 */
  readonly enabled: boolean;
  /** 分段。 */
  readonly sections: readonly SectionMeasurement[];
  /** 段覆盖。 */
  readonly state: AutomationState;
  /** 默认增益 dB。 */
  readonly defaultGainDb: number;
  /** 默认倾斜 dB。 */
  readonly defaultTiltDb: number;
  /** 平滑采样数。 */
  readonly smoothingSamples: number;
}

/**
 * 逐采样读取自动化增益/倾斜（与 applyAutomation 的滑动平均等效）。
 */
class AutomationCurve {
  private readonly sections: Array<{ start: number; end: number; gain: number; tilt: number }>;
  private readonly window: number;
  private cursor = 0;

  /**
   * @param plan 自动化描述
   * @param length 总长度
   */
  constructor(plan: AutomationPlan, length: number) {
    const overrides = new Map<number, { gainDb: number; eqTiltDb: number }>();
    for (const override of plan.state.sections) {
      overrides.set(override.sectionId, override);
    }
    this.sections = plan.sections.map((section) => {
      const override = overrides.get(section.index);
      return {
        start: Math.max(0, section.startSample),
        end: Math.min(length, section.endSample),
        gain: Math.max(-12, Math.min(12, override?.gainDb ?? plan.defaultGainDb)),
        tilt: Math.max(-6, Math.min(6, override?.eqTiltDb ?? plan.defaultTiltDb)),
      };
    });
    this.window = Math.max(0, Math.min(4800, Math.round(plan.smoothingSamples)));
  }

  /**
   * 区间均值：滑动平均窗口 [i, i+window-1]。
   *
   * @param index 采样索引
   * @param field 字段
   * @returns 均值
   */
  valueAt(index: number, field: "gain" | "tilt"): number {
    if (this.window <= 1) {
      return this.rawAt(index, field);
    }
    const from = index;
    const to = index + this.window;
    let sum = 0;
    for (let i = Math.max(0, this.cursor - 1); i < this.sections.length; i += 1) {
      const section = this.sections[i];
      if (!section) {
        continue;
      }
      if (section.end <= from) {
        continue;
      }
      if (section.start >= to) {
        break;
      }
      const overlap = Math.min(to, section.end) - Math.max(from, section.start);
      if (overlap > 0) {
        sum += overlap * section[field];
      }
    }
    return sum / this.window;
  }

  /**
   * 原始分段值（未平滑）。
   *
   * @param index 采样索引
   * @param field 字段
   * @returns 值
   */
  private rawAt(index: number, field: "gain" | "tilt"): number {
    for (const section of this.sections) {
      if (index >= section.start && index < section.end) {
        return section[field];
      }
    }
    return 0;
  }

  /**
   * 推进游标（区间起点单调递增）。
   *
   * @param index 当前索引
   */
  advance(index: number): void {
    while (this.cursor < this.sections.length && (this.sections[this.cursor]?.end ?? 0) <= index) {
      this.cursor += 1;
    }
  }

  /**
   * 计算最大相邻阶跃 dB（用于警告）。
   *
   * @returns 最大阶跃
   */
  maxStepDb(): number {
    if (this.window <= 1) {
      let maxStep = 0;
      for (let i = 1; i < this.sections.length; i += 1) {
        const previous = this.sections[i - 1];
        const current = this.sections[i];
        if (previous && current) {
          maxStep = Math.max(maxStep, Math.abs(current.gain - previous.gain));
        }
      }
      return maxStep;
    }
    let maxStep = 0;
    for (let i = 1; i < this.sections.length; i += 1) {
      const previous = this.sections[i - 1];
      const current = this.sections[i];
      if (previous && current) {
        maxStep = Math.max(maxStep, Math.abs(current.gain - previous.gain) / this.window);
      }
    }
    return maxStep;
  }
}

/** 输入增益与 DC 阶段。 */
export class InputGainDcStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "input-gain-dc";
  private readonly curve: AutomationCurve | null;
  private readonly length: number;

  /**
   * @param preGain 预增益
   * @param dcMean 每声道输入均值
   * @param automation 自动化描述；null 表示不启用
   * @param totalSamples 总采样数
   */
  constructor(
    private readonly preGain: number,
    private readonly dcMean: readonly number[],
    automation: AutomationPlan | null,
    totalSamples: number,
  ) {
    this.length = totalSamples;
    this.curve = automation && automation.enabled ? new AutomationCurve(automation, totalSamples) : null;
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
    const lows = data.lows instanceof Float64Array ? data.lows : new Float64Array(input.length);
    const output = input.map((channel, index) => {
      const mean = this.dcMean[index] ?? 0;
      const result = new Float32Array(channel.length);
      let low = lows[index] ?? 0;
      const alpha = 1 - Math.exp((-2 * Math.PI * 1200) / 48000);
      for (let i = 0; i < channel.length; i += 1) {
        let value = (channel[i] ?? 0) * this.preGain - mean * this.preGain;
        if (this.curve) {
          const position = ctx.inputStartSample + i;
          this.curve.advance(position);
          const gainDb = this.curve.valueAt(position, "gain");
          const tiltDb = this.curve.valueAt(position, "tilt");
          low += alpha * (value - low);
          const high = value - low;
          value =
            (low * Math.pow(10, -tiltDb / 2 / 20) + high * Math.pow(10, tiltDb / 2 / 20)) * Math.pow(10, gainDb / 20);
        }
        result[i] = value;
      }
      lows[index] = low;
      return result;
    });
    const warnings: string[] = [];
    if (this.curve && state === null && this.curve.maxStepDb() > 0.5) {
      warnings.push("AUTOMATION_STEP_EXCEEDED");
    }
    return { output, state: createStageState(this.moduleId, { lows }), warnings };
  }
}

/** De-hum 阶段。 */
export class DeHumStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "de-hum";
  private readonly sections: BiquadCoefficients[];

  /**
   * @param channels 声道数
   * @param sampleRate 采样率
   * @param hum50 是否处理 50Hz
   * @param hum60 是否处理 60Hz
   */
  constructor(
    private readonly channels: number,
    sampleRate: number,
    private readonly hum50: boolean,
    private readonly hum60: boolean,
  ) {
    this.sections = [];
    for (const base of [50, 60]) {
      if ((base === 50 && !hum50) || (base === 60 && !hum60)) {
        continue;
      }
      for (let harmonic = 1; harmonic <= 3; harmonic += 1) {
        const frequency = base * harmonic;
        if (frequency < sampleRate / 2 - 100) {
          this.sections.push(peaking(sampleRate, frequency, 20, -18));
        }
      }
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
    const z1 = readMatrix(data.z1, this.channels, this.sections.length);
    const z2 = readMatrix(data.z2, this.channels, this.sections.length);
    const output = input.map((channel, c) => {
      const result = new Float32Array(channel.length);
      let value = 0;
      const stateZ1 = z1[c] ?? new Float64Array(this.sections.length);
      const stateZ2 = z2[c] ?? new Float64Array(this.sections.length);
      for (let i = 0; i < channel.length; i += 1) {
        value = channel[i] ?? 0;
        for (let s = 0; s < this.sections.length; s += 1) {
          const coefficients = this.sections[s] as BiquadCoefficients;
          const y = coefficients.b0 * value + (stateZ1[s] ?? 0);
          stateZ1[s] = coefficients.b1 * value - coefficients.a1 * y + (stateZ2[s] ?? 0);
          stateZ2[s] = coefficients.b2 * value - coefficients.a2 * y;
          value = Math.fround(y);
        }
        result[i] = value;
      }
      z1[c] = stateZ1;
      z2[c] = stateZ2;
      return result;
    });
    const warnings: string[] = [];
    if (state === null) {
      if (this.hum50) {
        warnings.push("DE_HUM_50");
      }
      if (this.hum60) {
        warnings.push("DE_HUM_60");
      }
    }
    return { output, state: createStageState(this.moduleId, { z1, z2 }), warnings };
  }
}

/** 高通/低通阶段。 */
export class FilterStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "filters";

  /**
   * @param channels 声道数
   * @param sections 系数
   */
  constructor(
    private readonly channels: number,
    private readonly sections: readonly BiquadCoefficients[],
  ) {}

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
    const z1 = readMatrix(data.z1, this.channels, this.sections.length);
    const z2 = readMatrix(data.z2, this.channels, this.sections.length);
    const output = input.map((channel, c) => {
      const result = new Float32Array(channel.length);
      const stateZ1 = z1[c] ?? new Float64Array(this.sections.length);
      const stateZ2 = z2[c] ?? new Float64Array(this.sections.length);
      for (let i = 0; i < channel.length; i += 1) {
        let value = channel[i] ?? 0;
        for (let s = 0; s < this.sections.length; s += 1) {
          const coefficients = this.sections[s] as BiquadCoefficients;
          const y = coefficients.b0 * value + (stateZ1[s] ?? 0);
          stateZ1[s] = coefficients.b1 * value - coefficients.a1 * y + (stateZ2[s] ?? 0);
          stateZ2[s] = coefficients.b2 * value - coefficients.a2 * y;
          value = Math.fround(y);
        }
        result[i] = value;
      }
      z1[c] = stateZ1;
      z2[c] = stateZ2;
      return result;
    });
    return { output, state: createStageState(this.moduleId, { z1, z2 }), warnings: [] };
  }
}

/** 低频单声道化阶段。 */
export class MonoBelowStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "mono-below";
  private readonly lowSections: BiquadCoefficients[];
  private readonly highSections: BiquadCoefficients[];

  /**
   * @param channels 声道数
   * @param sampleRate 采样率
   * @param frequency 分频点
   */
  constructor(
    private readonly channels: number,
    sampleRate: number,
    frequency: number,
  ) {
    this.lowSections = [lowPass(sampleRate, frequency, 0.7071), lowPass(sampleRate, frequency, 0.7071)];
    this.highSections = [highPass(sampleRate, frequency, 0.7071), highPass(sampleRate, frequency, 0.7071)];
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
    const lowZ1 = readMatrix(data.lowZ1, this.channels, this.lowSections.length);
    const lowZ2 = readMatrix(data.lowZ2, this.channels, this.lowSections.length);
    const highZ1 = readMatrix(data.highZ1, this.channels, this.highSections.length);
    const highZ2 = readMatrix(data.highZ2, this.channels, this.highSections.length);
    const lows: Float32Array[] = [];
    const highs: Float32Array[] = [];
    for (let c = 0; c < this.channels; c += 1) {
      const channel = input[c];
      if (!channel) {
        lows.push(new Float32Array(0));
        highs.push(new Float32Array(0));
        continue;
      }
      lows.push(
        runSections(channel, this.lowSections, lowZ1[c] ?? new Float64Array(0), lowZ2[c] ?? new Float64Array(0)),
      );
      highs.push(
        runSections(channel, this.highSections, highZ1[c] ?? new Float64Array(0), highZ2[c] ?? new Float64Array(0)),
      );
    }
    const length = input[0]?.length ?? 0;
    const monoLow = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      let sum = 0;
      for (const low of lows) {
        sum += low[i] ?? 0;
      }
      monoLow[i] = sum / Math.max(1, lows.length);
    }
    const output = highs.map((high) => {
      const result = new Float32Array(high.length);
      for (let i = 0; i < high.length; i += 1) {
        result[i] = (high[i] ?? 0) + (monoLow[i] ?? 0);
      }
      return result;
    });
    return {
      output,
      state: createStageState(this.moduleId, { lowZ1, lowZ2, highZ1, highZ2 }),
      warnings: [],
    };
  }
}

/** 供引擎使用的模块定义守卫（保持类型引用，避免未使用导入）。 */
export type StageModule = Pick<AudioModuleDefinition, "id" | "stage">;

export { DeclipStage, DeClickStage, type DeclipPlan } from "./linear-repair";
export { dropChannels } from "../chunked";
