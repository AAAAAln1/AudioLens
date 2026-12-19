/**
 * 分块修复阶段：Declip（cubic/AR）与 De-click（5 点中值）。
 *
 * 实现与整段算法逐采样一致：前瞻 run 与 2 采样保留窗口跨块延续。
 */
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import { appendChannels } from "../chunked";

/** Declip 设置。 */
export interface DeclipPlan {
  /** 模式。 */
  readonly mode: "cubic" | "ar";
  /** 最长 run。 */
  readonly maxRun: number;
  /** AR 阶数。 */
  readonly arOrder: number;
  /** 混合比。 */
  readonly blend: number;
  /** 削波阈值。 */
  readonly clippingLevel: number;
}

/** 历史窗口容量（与旧实现一致，最多保留最近 256 个输出样本）。 */
const HISTORY_CAPACITY = 256;

/** 单声道 Declip 状态。 */
interface DeclipChannel {
  /** 环形历史缓冲（定长，避免逐样本分配）。 */
  history: Float32Array;
  /** 已写入的历史样本数（≤ HISTORY_CAPACITY）。 */
  historyLength: number;
  /** 下一次写入位置。 */
  historyWrite: number;
  run: number[];
  inRun: boolean;
  count: number;
}

/**
 * 读取最近一个历史样本。
 *
 * @param state 声道状态
 * @returns 样本；无历史时为 0
 */
function lastHistory(state: DeclipChannel): number {
  if (state.historyLength === 0) {
    return 0;
  }
  const index = (state.historyWrite - 1 + HISTORY_CAPACITY) % HISTORY_CAPACITY;
  return state.history[index] ?? 0;
}

/**
 * 按时间顺序展开历史。
 *
 * @param state 声道状态
 * @returns 历史样本（旧 → 新）
 */
function orderedHistory(state: DeclipChannel): number[] {
  const result: number[] = [];
  const start = (state.historyWrite - state.historyLength + HISTORY_CAPACITY * 2) % HISTORY_CAPACITY;
  for (let i = 0; i < state.historyLength; i += 1) {
    result.push(state.history[(start + i) % HISTORY_CAPACITY] ?? 0);
  }
  return result;
}

/** Declip 阶段。 */
export class DeclipStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "declip";
  private readonly threshold: number;
  private readonly maxRun: number;
  private readonly order: number;
  private readonly blend: number;

  /**
   * @param plan 设置
   * @param channels 声道数
   */
  constructor(
    private readonly plan: DeclipPlan,
    private readonly channels: number,
  ) {
    this.threshold = Math.max(0.5, Math.min(1, plan.clippingLevel));
    this.maxRun = Math.max(16, Math.min(256, Math.round(plan.maxRun)));
    this.order = Math.max(2, Math.min(16, Math.round(plan.arOrder)));
    this.blend = Math.max(0, Math.min(1, plan.blend));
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
    const states = this.readStates(data);
    const queues: number[][] = Array.from({ length: this.channels }, () => []);
    const warnings: string[] = [];
    for (let c = 0; c < this.channels; c += 1) {
      const channel = input[c];
      if (!channel) {
        continue;
      }
      const channelState = states[c];
      if (!channelState) {
        continue;
      }
      for (let i = 0; i < channel.length; i += 1) {
        const value = channel[i] ?? 0;
        const queue = queues[c] ?? [];
        queues[c] = queue;
        if (channelState.inRun) {
          if (Math.abs(value) >= this.threshold) {
            channelState.run.push(value);
            continue;
          }
          this.finishRun(channelState, value, queue, warnings);
          this.emitValue(channelState, value, queue);
          continue;
        }
        if (Math.abs(value) >= this.threshold) {
          channelState.inRun = true;
          channelState.run.push(value);
          continue;
        }
        this.emitValue(channelState, value, queue);
      }
    }
    const output = this.drainQueues(queues, states);
    return { output, state: createStageState(this.moduleId, { states: this.writeStates(states) }), warnings };
  }

  /**
   * 输入结束：收尾未完成的 run。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    const states = this.readStates(data);
    const queues: number[][] = Array.from({ length: this.channels }, () => []);
    const warnings: string[] = [];
    for (let c = 0; c < this.channels; c += 1) {
      const channelState = states[c];
      const queue = queues[c] ?? [];
      queues[c] = queue;
      if (!channelState) {
        continue;
      }
      if (channelState.inRun) {
        this.finishRun(channelState, null, queue, warnings);
        channelState.inRun = false;
      }
    }
    return {
      output: this.drainQueues(queues, states),
      state: createStageState(this.moduleId, { states: this.writeStates(states) }),
      warnings,
    };
  }

  /**
   * 读取可序列化状态。
   *
   * @param data 数据
   * @returns 每声道状态
   */
  private readStates(data: Record<string, unknown>): DeclipChannel[] {
    const raw = data.states;
    if (Array.isArray(raw) && raw.length === this.channels) {
      return raw.map((entry) => {
        const record = entry as { history?: unknown; run?: unknown; inRun?: unknown; count?: unknown };
        const values = Array.isArray(record.history)
          ? (record.history as number[])
          : record.history instanceof Float32Array
            ? Array.from(record.history)
            : [];
        const kept = values.slice(-HISTORY_CAPACITY);
        const history = new Float32Array(HISTORY_CAPACITY);
        history.set(kept, 0);
        return {
          history,
          historyLength: kept.length,
          historyWrite: kept.length % HISTORY_CAPACITY,
          run: Array.isArray(record.run) ? (record.run as number[]) : [],
          inRun: record.inRun === true,
          count: typeof record.count === "number" ? record.count : 0,
        };
      });
    }
    return Array.from({ length: this.channels }, () => ({
      history: new Float32Array(HISTORY_CAPACITY),
      historyLength: 0,
      historyWrite: 0,
      run: [],
      inRun: false,
      count: 0,
    }));
  }

  /**
   * 写出状态。
   *
   * @param states 状态
   * @returns 可序列化数据
   */
  private writeStates(states: DeclipChannel[]): Array<Record<string, unknown>> {
    return states.map((state) => ({
      history: orderedHistory(state),
      run: [...state.run],
      inRun: state.inRun,
      count: state.count,
    }));
  }

  /**
   * 收尾一个 run。
   *
   * @param state 声道状态
   * @param after 结束后的样本；null 表示输入结束
   * @param queue 输出队列
   * @param warnings 警告
   */
  private finishRun(state: DeclipChannel, after: number | null, queue: number[], warnings: string[]): void {
    const runLength = state.run.length;
    const before = lastHistory(state);
    if (runLength > this.maxRun) {
      warnings.push("DECLIP_SKIPPED_LONG_RUN");
      for (const value of state.run) {
        this.emitResolved(state, value, queue);
      }
      state.run = [];
      state.inRun = false;
      return;
    }
    const afterValue = after === null ? before : after;
    const history = orderedHistory(state);
    const working = [...history, ...state.run];
    const historyLimit = Math.min(history.length, this.order * 4);
    let coefficients: number[] = [];
    if (this.plan.mode === "ar") {
      const start = working.length - state.run.length - historyLimit;
      const autocorrelation = new Array<number>(this.order + 1).fill(0);
      for (let lag = 0; lag <= this.order; lag += 1) {
        let sum = 0;
        for (let i = Math.max(0, start); i + lag < working.length - state.run.length; i += 1) {
          sum += (working[i] ?? 0) * (working[i + lag] ?? 0);
        }
        autocorrelation[lag] = sum;
      }
      coefficients = levinson(autocorrelation, this.order);
    }
    const runStartInWorking = working.length - state.run.length;
    for (let i = 0; i < runLength; i += 1) {
      const t = runLength > 1 ? (i + 0.5) / runLength : 0.5;
      const cubic = before * (1 - t) + afterValue * t + 0.15 * Math.sin(Math.PI * t) * (afterValue - before);
      const predicted = this.plan.mode === "ar" ? predictFrom(working, runStartInWorking + i, coefficients) : cubic;
      const target = this.plan.mode === "ar" ? cubic * 0.3 + predicted * 0.7 : cubic;
      const original = working[runStartInWorking + i] ?? 0;
      const repaired = Math.max(-0.999999, Math.min(0.999999, original * (1 - this.blend) + target * this.blend));
      working[runStartInWorking + i] = repaired;
      this.emitResolved(state, repaired, queue);
    }
    state.run = [];
    state.inRun = false;
  }

  /**
   * 输出一个普通样本。
   *
   * @param state 声道状态
   * @param value 值
   * @param queue 输出队列
   */
  private emitValue(state: DeclipChannel, value: number, queue: number[]): void {
    this.emitResolved(state, value, queue);
  }

  /**
   * 输出并维护历史。
   *
   * @param state 声道状态
   * @param value 值
   * @param queue 输出队列
   */
  private emitResolved(state: DeclipChannel, value: number, queue: number[]): void {
    queue.push(value);
    state.count += 1;
    state.history[state.historyWrite] = value;
    state.historyWrite = (state.historyWrite + 1) % HISTORY_CAPACITY;
    if (state.historyLength < HISTORY_CAPACITY) {
      state.historyLength += 1;
    }
  }

  /**
   * 把各声道队列按最短长度输出。
   *
   * @param queues 队列
   * @param states 状态
   * @returns 输出
   */
  private drainQueues(queues: number[][], states: DeclipChannel[]): Float32Array[] {
    const count = Math.min(...queues.map((queue) => queue.length));
    const output = queues.map((queue) => {
      const values = Float32Array.from(queue.slice(0, count));
      queue.splice(0, count);
      return values;
    });
    for (let c = 0; c < states.length; c += 1) {
      const state = states[c];
      if (state) {
        state.count += 0;
      }
    }
    return output;
  }
}

/**
 * Levinson-Durbin。
 *
 * @param autocorrelation 自相关
 * @param order 阶数
 * @returns 系数
 */
function levinson(autocorrelation: readonly number[], order: number): number[] {
  const coefficients = new Array<number>(order).fill(0);
  if ((autocorrelation[0] ?? 0) <= 1e-12) {
    return coefficients;
  }
  let error = autocorrelation[0] ?? 0;
  const a: number[][] = Array.from({ length: order + 1 }, () => new Array<number>(order + 1).fill(0));
  for (let m = 1; m <= order; m += 1) {
    const current = a[m];
    const previous = a[m - 1];
    if (!current || !previous) {
      break;
    }
    let reflection = autocorrelation[m] ?? 0;
    for (let i = 1; i < m; i += 1) {
      reflection -= (previous[i] ?? 0) * (autocorrelation[m - i] ?? 0);
    }
    reflection = error > 0 ? reflection / error : 0;
    current[m] = reflection;
    for (let i = 1; i < m; i += 1) {
      current[i] = (previous[i] ?? 0) - reflection * (previous[m - i] ?? 0);
    }
    error *= 1 - reflection * reflection;
    if (error <= 0) {
      break;
    }
  }
  const last = a[order];
  if (last) {
    for (let i = 0; i < order; i += 1) {
      coefficients[i] = last[i + 1] ?? 0;
    }
  }
  return coefficients;
}

/**
 * AR 预测。
 *
 * @param data 工作数组
 * @param index 当前位置
 * @param coefficients 系数
 * @returns 预测值
 */
function predictFrom(data: readonly number[], index: number, coefficients: readonly number[]): number {
  let value = 0;
  for (let i = 0; i < coefficients.length; i += 1) {
    value += (coefficients[i] ?? 0) * (data[index - 1 - i] ?? 0);
  }
  return value;
}

/** De-click 阶段（5 点中值，阈值 0.35）。 */
export class DeClickStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "de-click";

  /**
   * @param channels 声道数
   */
  constructor(private readonly channels: number) {}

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
    const pending =
      data.pending instanceof Array ? readChannelArray(data.pending) : input.map(() => new Float32Array(0));
    const counts = Array.isArray(data.counts) ? (data.counts as number[]) : new Array<number>(this.channels).fill(0);
    const merged = appendChannels(pending, input);
    const output: Float32Array[] = [];
    const kept: Float32Array[] = [];
    const nextCounts: number[] = [];
    let repaired = 0;
    for (let c = 0; c < this.channels; c += 1) {
      const channel = merged[c] ?? new Float32Array(0);
      const values: number[] = [];
      let index = Math.min(counts[c] ?? 0, channel.length);
      while (index + 2 < channel.length) {
        if (index < 2) {
          values.push(channel[index] ?? 0);
          index += 1;
          continue;
        }
        const window = [
          channel[index - 2] ?? 0,
          channel[index - 1] ?? 0,
          channel[index] ?? 0,
          channel[index + 1] ?? 0,
          channel[index + 2] ?? 0,
        ].sort((a, b) => a - b);
        const median = window[2] ?? 0;
        if (Math.abs((channel[index] ?? 0) - median) > 0.35) {
          values.push(median);
          repaired += 1;
        } else {
          values.push(channel[index] ?? 0);
        }
        index += 1;
      }
      output.push(Float32Array.from(values));
      const from = Math.max(0, index - 2);
      kept.push(channel.slice(from));
      nextCounts.push(index - from);
    }
    return {
      output,
      state: createStageState(this.moduleId, { pending: kept, counts: nextCounts }),
      warnings: repaired > 0 ? [`DE_CLICKED_${repaired}`] : [],
    };
  }

  /**
   * 输入结束：输出最后两个未处理样本。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    const pending = data.pending instanceof Array ? readChannelArray(data.pending) : [];
    const counts = Array.isArray(data.counts) ? (data.counts as number[]) : [];
    return {
      output: pending.map((channel, index) => channel.slice(counts[index] ?? 0)),
      state: createStageState(this.moduleId, { pending: [], counts: [] }),
      warnings: [],
    };
  }
}

/**
 * 读取声道数组数据。
 *
 * @param raw 原始值
 * @returns 声道数组
 */
function readChannelArray(raw: unknown): Float32Array[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((entry) => (entry instanceof Float32Array ? entry : new Float32Array(0)));
}
