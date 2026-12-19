/**
 * 流式真峰值：32 抽头环形窗口 + 峰值门限，与整段 `truePeakDbtp` 同口径。
 */
import { scanTruePeakWindow } from "../dsp/truepeak-scan";
import { buildKernel } from "./streaming-resampler";

/** 真峰值相位核。 */
const TP_KERNELS: readonly Float64Array[] = Array.from({ length: 3 }, (_, index) => buildKernel(0.5, (index + 1) / 4));

/** 单声道真峰值环形状态。 */
interface PeakChannelState {
  /** 缓冲（从 bufferStart 起）。 */
  buffer: Float64Array;
  /** 缓冲起始绝对索引。 */
  bufferStart: number;
  /** 下一个待评估位置。 */
  next: number;
  /** 已收到的采样总数。 */
  received: number;
}

/** 流式真峰值累加器。 */
export class StreamingTruePeak {
  private readonly states: PeakChannelState[];
  private peak = 0;

  /**
   * @param channels 声道数
   */
  constructor(
    channels: number,
    private readonly frames?: { size: number; peaks: Float32Array; threshold: number },
  ) {
    this.states = Array.from({ length: Math.max(1, channels) }, () => ({
      buffer: new Float64Array(0),
      bufferStart: 0,
      next: 0,
      received: 0,
    }));
  }

  /**
   * 推入一块采样。
   *
   * @param channels 每声道采样
   */
  push(channels: readonly Float32Array[]): void {
    for (let c = 0; c < this.states.length; c += 1) {
      const channel = channels[c];
      const state = this.states[c];
      if (!channel || !state) {
        continue;
      }
      const merged = new Float64Array(state.buffer.length + channel.length);
      merged.set(state.buffer, 0);
      merged.set(channel, state.buffer.length);
      state.buffer = merged;
      state.received += channel.length;
      for (let i = 0; i < channel.length; i += 1) {
        const absolute = Math.abs(channel[i] ?? 0);
        if (absolute > this.peak) {
          this.peak = absolute;
        }
      }
      this.evaluate(state, false);
    }
  }

  /**
   * 冲刷并返回 dBTP。
   *
   * @returns dBTP；静音返回 -Infinity
   */
  finish(): number {
    for (const state of this.states) {
      this.evaluate(state, true);
    }
    return this.peak > 0 ? 20 * Math.log10(this.peak) : -Infinity;
  }

  /**
   * 评估可确定位置。
   *
   * @param state 声道状态
   * @param final 是否输入结束
   */
  private evaluate(state: PeakChannelState, final: boolean): void {
    const end = state.bufferStart + state.buffer.length;
    // 门限只会上升，已经低于门限的位置无需在后续重叠窗口中重新检查。
    let candidate = 0;
    while (final ? state.next < state.received : state.next + 16 < end) {
      const threshold = this.frames?.threshold ?? this.peak * 10 ** (-6 / 20);
      const start = state.next - state.bufferStart - 15;
      const stop = Math.min(state.buffer.length, start + 32);
      candidate = Math.max(candidate, start);
      while (candidate < stop && !(Math.abs(state.buffer[candidate]!) >= threshold)) {
        candidate += 1;
      }
      if (this.frames && candidate < stop) {
        // 规划局部限峰时，不能用全曲最大峰值跳过后续较弱的峰。
        const frame = Math.floor(state.next / this.frames.size);
        const sample = Math.abs(state.buffer[state.next - state.bufferStart]!);
        const peak = scanTruePeakWindow(state.buffer, start, TP_KERNELS, sample);
        this.peak = Math.max(this.peak, peak);
        if (peak > this.frames.peaks[frame]!) this.frames.peaks[frame] = peak;
      } else if (candidate < stop && this.peak > 0) {
        this.peak = scanTruePeakWindow(state.buffer, start, TP_KERNELS, this.peak);
      }
      state.next += 1;
    }
    const keepFrom = Math.max(state.bufferStart, state.next - 17);
    const drop = keepFrom - state.bufferStart;
    if (drop > 0) {
      state.buffer = state.buffer.slice(drop);
      state.bufferStart += drop;
    }
  }
}
