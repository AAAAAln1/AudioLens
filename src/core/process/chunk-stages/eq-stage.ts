/**
 * 分块频域阶段：闭环 EQ（stride 块渲染 + 上下文重叠）。
 */
import { filterFrame, sqrtHann } from "../../dsp/fft";
import { AudioLensError } from "../../errors";
import {
  createStageState,
  readStageData,
  type ChunkStage,
  type StageContext,
  type StageEmit,
  type StageState,
} from "../chunked";
import { mergeChannels, mergeOutput, readChannels } from "./ola";

/** 闭环 EQ 阶段。 */
export class EqStage implements ChunkStage {
  /** 模块 ID。 */
  readonly moduleId = "closed-loop-eq";
  private buffer: Float32Array[] = [];
  private bufferStart = 0;
  private blockIndex = 0;
  private readonly stride: number;
  private readonly context: number;
  private readonly fftSize: number;
  private gain: Float64Array;

  /**
   * @param gain 每 bin 线性增益
   * @param channels 声道数
   * @param fftSize FFT 长度
   */
  constructor(
    gain: Float64Array,
    private readonly channels: number,
    fftSize: 2048 | 4096 | 8192,
  ) {
    this.gain = gain;
    this.fftSize = fftSize;
    this.stride = (fftSize / 4) * 128;
    this.context = fftSize * 2;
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
    this.bufferStart = typeof data.bufferStart === "number" ? data.bufferStart : this.bufferStart;
    this.blockIndex = typeof data.blockIndex === "number" ? data.blockIndex : this.blockIndex;
    if (Array.isArray(data.buffer)) {
      this.buffer = readChannels(data.buffer);
    }
    this.buffer = mergeChannels(this.buffer, input);
    const output = this.render(false);
    return {
      output,
      state: createStageState(this.moduleId, {
        bufferStart: this.bufferStart,
        blockIndex: this.blockIndex,
        buffer: this.buffer,
      }),
      warnings: [],
    };
  }

  /**
   * 输入结束：渲染最后一个块。
   *
   * @param state 状态
   * @returns 剩余输出
   */
  flush(state: StageState | null): StageEmit {
    const data = readStageData(state, this.moduleId);
    this.bufferStart = typeof data.bufferStart === "number" ? data.bufferStart : this.bufferStart;
    this.blockIndex = typeof data.blockIndex === "number" ? data.blockIndex : this.blockIndex;
    if (Array.isArray(data.buffer)) {
      this.buffer = readChannels(data.buffer);
    }
    return {
      output: this.render(true),
      state: createStageState(this.moduleId, { bufferStart: this.bufferStart, blockIndex: this.blockIndex }),
      warnings: [],
    };
  }

  /**
   * 渲染已可确定的块。
   *
   * @param final 是否结束
   * @returns 输出
   */
  private render(final: boolean): Float32Array[] {
    const blocks: Float32Array[][] = [];
    const total = this.bufferStart + (this.buffer[0]?.length ?? 0);
    while (true) {
      const blockStart = this.blockIndex * this.stride;
      const from = Math.max(0, blockStart - this.context);
      const to = Math.min(total, blockStart + this.stride + this.context);
      if (!final && to < blockStart + this.stride + this.context) {
        break;
      }
      if (final && blockStart >= total) {
        break;
      }
      const segment = this.buffer.map((channel) => channel.subarray(from - this.bufferStart, to - this.bufferStart));
      const rendered = renderBlock(segment, this.gain, this.fftSize);
      const validEnd = Math.min(total, blockStart + this.stride);
      const startOffset = blockStart - from;
      const count = Math.max(0, validEnd - blockStart);
      blocks.push(rendered.map((channel) => channel.slice(startOffset, startOffset + count)));
      this.blockIndex += 1;
    }
    const keepFrom = Math.max(0, this.blockIndex * this.stride - this.context);
    if (keepFrom > this.bufferStart) {
      this.buffer = this.buffer.map((channel) => channel.slice(Math.min(channel.length, keepFrom - this.bufferStart)));
      this.bufferStart = keepFrom;
    }
    // 一次调用可能确定多个块；必须按声道合并，否则下游只看到第一个块。
    return mergeOutput(blocks, this.channels);
  }
}

/**
 * 渲染单个 EQ 块（与 renderWithGain 的单块逻辑一致）。
 *
 * @param segment 段（含上下文）
 * @param gain 每 bin 线性增益
 * @param fftSize FFT 长度
 * @returns 渲染结果
 */
export function renderBlock(segment: readonly Float32Array[], gain: Float64Array, fftSize: number): Float32Array[] {
  if (![2048, 4096, 8192].includes(fftSize)) {
    throw new AudioLensError("DSP_INVALID_LENGTH", `STFT fftSize 仅允许 2048/4096/8192，实际 ${fftSize}`);
  }
  const hop = fftSize / 4;
  const window = sqrtHann(fftSize);
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  // 每个有效样点由四帧覆盖，累加顺序与 istft 相同。归一化因子只随 hop 内相位变化。
  const norm = new Float64Array(hop);
  for (let i = fftSize - 1; i >= 0; i -= 1) {
    norm[i % hop] = norm[i % hop]! + window[i]! * window[i]!;
  }
  return segment.map((channel) => {
    const sum = new Float64Array(channel.length);
    for (let start = hop - fftSize; start < channel.length; start += hop) {
      const first = Math.max(0, -start);
      const end = Math.min(fftSize, channel.length - start);
      if (first > 0) real.fill(0, 0, first);
      if (end < fftSize) real.fill(0, end);
      for (let i = first; i < end; i += 1) real[i] = channel[start + i]! * window[i]!;
      filterFrame(real, imag, gain);
      for (let i = first; i < end; i += 1) {
        sum[start + i] = sum[start + i]! + real[i]! * window[i]!;
      }
    }
    const time = new Float32Array(channel.length);
    for (let i = 0; i < time.length; i += 1) time[i] = sum[i]! / norm[i % hop]!;
    return time;
  });
}
