/**
 * 分块阶段（电平）：响度归一（静态操作序列）、软削波与真峰值收敛。
 *
 * 全曲统计在两遍式规划中完成，渲染阶段只按预计算的静态操作逐采样执行，
 * 因此与整段结果一致且内存有界。
 */
import { softClipSample, type SoftClipSettings } from "../limiter";
import type { LinkedEnvelope } from "../loudness-policy";
import { createStageState, type ChunkStage, type StageContext, type StageEmit, type StageState } from "../chunked";

/** 逐采样静态操作。 */
export type StaticOp = { readonly kind: "gain"; readonly gainDb: number } | { readonly kind: "softclip" };

/**
 * 应用静态操作序列。
 *
 * @param value 输入
 * @param ops 操作
 * @param softClip 软削波设置
 * @returns 输出
 */
export function applyStaticOps(value: number, ops: readonly StaticOp[], softClip: SoftClipSettings): number {
  let current = value;
  for (const op of ops) {
    if (op.kind === "gain") {
      current *= Math.pow(10, op.gainDb / 20);
    } else {
      current = softClipSample(current, softClip);
    }
  }
  return current;
}

/**
 * 把操作序列编译为可复用的增益因子与步骤表，降低逐采样开销。
 *
 * @param ops 操作
 * @param softClip 软裁剪设置
 * @returns 渲染器
 */
export function compileOps(ops: readonly StaticOp[], softClip: SoftClipSettings): (value: number) => number {
  if (ops.length === 0) {
    return (value) => value;
  }
  const steps = ops.map((op) =>
    op.kind === "gain" ? { gain: Math.pow(10, op.gainDb / 20), clip: false } : { gain: 1, clip: true },
  );
  return (value) => {
    let current = value;
    for (const step of steps) {
      current *= step.gain;
      if (step.clip) {
        current = softClipSample(current, softClip);
      }
    }
    return current;
  };
}

/** 响度归一阶段（静态操作）。 */
export class LoudnessStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "loudness";
  private readonly render: (value: number) => number;

  /**
   * @param ops 操作序列
   * @param softClip 软削波设置
   */
  constructor(ops: readonly StaticOp[], softClip: SoftClipSettings) {
    this.render = compileOps(ops, softClip);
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
    const output = input.map((channel) => {
      const result = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) {
        result[i] = this.render(channel[i] ?? 0);
      }
      return result;
    });
    return { output, state: createStageState(this.moduleId, state?.data ?? {}), warnings: [] };
  }
}

/** 软削波与峰值收敛阶段。 */
export class PeakStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "soft-clip-peak";
  private readonly render: (value: number) => number;

  /**
   * @param softClip 软削波设置（无条件先执行一次）
   * @param ops 峰值操作
   */
  constructor(
    private readonly softClip: SoftClipSettings,
    ops: readonly StaticOp[],
    private readonly envelope?: LinkedEnvelope,
  ) {
    const after = compileOps(ops, softClip);
    this.render = (value) => after(softClipSample(value, softClip));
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
    const envelope = this.envelope;
    if (envelope) {
      const { size, gains } = envelope;
      const offset = Number(state?.data.offset ?? 0);
      const length = input[0]?.length ?? 0;
      const output = input.map(() => new Float32Array(length));
      // 用本阶段收到的样本计数定位，前置频谱处理可能延迟或在尾块发出数据。
      for (let i = 0; i < length; i += 1) {
        const position = (offset + i) / size;
        const frame = Math.floor(position);
        const gain = gains[frame]! + (gains[frame + 1]! - gains[frame]!) * (position - frame);
        for (let c = 0; c < input.length; c += 1) output[c]![i] = this.render(input[c]![i]!) * gain;
      }
      return { output, state: createStageState(this.moduleId, { offset: offset + length }), warnings: [] };
    }
    const output = input.map((channel) => {
      const result = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) {
        result[i] = this.render(channel[i] ?? 0);
      }
      return result;
    });
    return { output, state: createStageState(this.moduleId, state?.data ?? {}), warnings: [] };
  }
}
