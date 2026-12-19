/**
 * 分块处理引擎：把 19 段处理链组织为「推入-产出」的流式管道。
 *
 * 每个阶段可以缓冲/延迟输出（前瞻、STFT 对齐），引擎只保证：
 * 1. 每个输入采样恰好被每个阶段消费一次；
 * 2. 结束时按顺序冲刷，输出总长与输入一致；
 * 3. 取消信号在每个块边界检查。
 */
import { AudioLensError } from "../errors";

/** 阶段状态（可序列化）。 */
export interface StageState {
  /** 模块 ID。 */
  readonly moduleId: string;
  /** 状态数据（仅可序列化值）。 */
  readonly data: Record<string, unknown>;
}

/** 阶段上下文。 */
export interface StageContext {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channelCount: number;
  /** 总采样数。 */
  readonly totalSamples: number;
  /** 本块第一个输入的绝对采样位置。 */
  readonly inputStartSample: number;
  /** 中止信号。 */
  readonly signal?: AbortSignal;
}

/** 阶段输出。 */
export interface StageEmit {
  /** 已可确定的输出（长度可短于输入）。 */
  readonly output: Float32Array[];
  /** 阶段状态。 */
  readonly state: StageState;
  /** 本块产生的警告。 */
  readonly warnings: readonly string[];
}

/** 分块阶段。 */
export interface ChunkStage {
  /** 模块 ID（用于状态校验）。 */
  readonly moduleId: string;
  /**
   * 推入一块输入。
   *
   * @param input 输入声道（等长）
   * @param ctx 上下文
   * @param state 上一块状态；首块为 null
   * @returns 已可确定的输出
   */
  push(input: Float32Array[], ctx: StageContext, state: StageState | null): StageEmit;
  /**
   * 输入结束，冲刷内部缓冲。
   *
   * @param state 最终状态
   * @param ctx 上下文
   * @returns 剩余输出与最终警告
   */
  flush?(state: StageState | null, ctx: StageContext): StageEmit;
}

/**
 * 创建阶段状态。
 *
 * @param moduleId 模块 ID
 * @param data 数据
 * @returns 状态
 */
export function createStageState(moduleId: string, data: Record<string, unknown>): StageState {
  return { moduleId, data };
}

/**
 * 校验并读取阶段状态。
 *
 * @param state 状态
 * @param moduleId 期望模块 ID
 * @returns 数据
 * @throws AudioLensError 模块不匹配
 */
export function readStageData(state: StageState | null, moduleId: string): Record<string, unknown> {
  if (!state) {
    return {};
  }
  if (state.moduleId !== moduleId) {
    throw new AudioLensError("CHUNK_STATE_INVALID", `阶段状态模块不匹配：期望 ${moduleId}，实际 ${state.moduleId}`, {
      moduleId,
      actual: state.moduleId,
    });
  }
  return state.data;
}

/**
 * 序列化阶段状态：TypedArray 转普通数组，便于持久化与校验。
 *
 * @param state 状态
 * @returns 可 JSON 序列化结构
 */
export function serializeStageState(state: StageState): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state.data)) {
    data[key] = serializeValue(value);
  }
  return { moduleId: state.moduleId, data };
}

/**
 * 反序列化阶段状态。
 *
 * @param raw 序列化结构
 * @param typedKeys 需要还原为 Float64Array 的键
 * @returns 状态
 * @throws AudioLensError 结构非法
 */
export function deserializeStageState(raw: unknown, typedKeys: readonly string[] = []): StageState {
  if (!raw || typeof raw !== "object") {
    throw new AudioLensError("CHUNK_STATE_INVALID", "阶段状态结构非法");
  }
  const record = raw as { moduleId?: unknown; data?: unknown };
  if (typeof record.moduleId !== "string" || !record.data || typeof record.data !== "object") {
    throw new AudioLensError("CHUNK_STATE_INVALID", "阶段状态缺少 moduleId 或 data");
  }
  const source = record.data as Record<string, unknown>;
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typedKeys.includes(key) && Array.isArray(value)) {
      data[key] = Float64Array.from(value as number[]);
      continue;
    }
    data[key] = value;
  }
  return { moduleId: record.moduleId, data };
}

/**
 * 递归序列化值。
 *
 * @param value 值
 * @returns 可序列化值
 */
function serializeValue(value: unknown): unknown {
  if (value instanceof Float32Array || value instanceof Float64Array) {
    return Array.from(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => serializeValue(entry));
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = serializeValue(entry);
    }
    return result;
  }
  return value;
}

/**
 * 追加声道数据到待处理缓冲。
 *
 * @param pending 现有缓冲（可为空数组）
 * @param incoming 新数据
 * @returns 合并后的缓冲
 */
export function appendChannels(pending: Float32Array[], incoming: Float32Array[]): Float32Array[] {
  return incoming.map((channel, index) => {
    const previous = pending[index] ?? new Float32Array(0);
    if (previous.length === 0) {
      return channel.slice();
    }
    const merged = new Float32Array(previous.length + channel.length);
    merged.set(previous, 0);
    merged.set(channel, previous.length);
    return merged;
  });
}

/**
 * 截取每个声道的前 count 个采样（返回新数组）。
 *
 * @param channels 声道
 * @param count 采样数
 * @returns 截取结果
 */
export function takeChannels(channels: Float32Array[], count: number): Float32Array[] {
  return channels.map((channel) => channel.slice(0, Math.max(0, Math.min(channel.length, count))));
}

/**
 * 丢弃每个声道的前 count 个采样。
 *
 * @param channels 声道
 * @param count 采样数
 * @returns 剩余部分
 */
export function dropChannels(channels: Float32Array[], count: number): Float32Array[] {
  return channels.map((channel) => (count >= channel.length ? new Float32Array(0) : channel.slice(count)));
}

/** 阶段输出统计。 */
export interface StageTraceStat {
  /** 峰值 dBFS。 */
  peakDb: number;
  /** 采样数（每声道）。 */
  samples: number;
}

/**
 * 更新峰值统计。
 *
 * @param stat 统计
 * @param channels 输出
 */
export function updateStageStat(stat: StageTraceStat, channels: readonly Float32Array[]): void {
  let peak = Math.pow(10, stat.peakDb / 20);
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const absolute = Math.abs(channel[i] ?? 0);
      if (absolute > peak) {
        peak = absolute;
      }
    }
  }
  stat.peakDb = peak > 0 ? 20 * Math.log10(peak) : -120;
}

/**
 * 创建初始统计。
 *
 * @returns 统计
 */
export function createStageStat(): StageTraceStat {
  return { peakDb: -120, samples: 0 };
}
