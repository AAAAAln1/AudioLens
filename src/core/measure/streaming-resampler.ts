/**
 * 流式重采样器：与整段 `resample` 相同的 32 抽头 Kaiser 核与相位量化，
 * 按块维护尾部历史，内存与输入长度无关。
 */
import { resamplingKernels } from "../audio/resample";
import { AudioLensError } from "../errors";
export { buildKernel } from "../audio/resample";

/** 单声道流式重采样器（与 `resample` 相同的核与相位量化）。 */
export class StreamingResampler {
  private readonly ratio: number;
  private readonly kernelAt: ReturnType<typeof resamplingKernels>;
  /** 待处理源数据（从 pendingStart 起）。 */
  private pending: Float64Array;
  private pendingStart = 0;
  private nextOutput = 0;

  /**
   * @param sourceRate 源采样率
   * @param targetRate 目标采样率
   */
  constructor(sourceRate: number, targetRate: number) {
    if (!(sourceRate > 0) || !(targetRate > 0)) {
      throw new AudioLensError("DSP_INVALID_LENGTH", `重采样采样率非法：${sourceRate} -> ${targetRate}`);
    }
    this.ratio = sourceRate / targetRate;
    this.kernelAt = resamplingKernels(sourceRate, targetRate);
    this.pending = new Float64Array(0);
  }

  /** 已产出的输出采样数。 */
  get outputLength(): number {
    return this.nextOutput;
  }

  /**
   * 推入一块源采样。
   *
   * @param samples 源采样
   * @returns 已能确定的输出
   */
  push(samples: Float32Array | Float64Array): Float32Array {
    const merged = new Float64Array(this.pending.length + samples.length);
    merged.set(this.pending, 0);
    merged.set(samples, this.pending.length);
    this.pending = merged;
    return this.drain(false);
  }

  /**
   * 冲刷剩余输出。
   *
   * @returns 输出尾部
   */
  finish(): Float32Array {
    return this.drain(true);
  }

  /**
   * 产出可确定输出并裁剪历史。
   *
   * @param final 是否输入结束
   * @returns 输出
   */
  private drain(final: boolean): Float32Array {
    const end = this.pendingStart + this.pending.length;
    // 尾部沿用原有 base <= end 规则，最后一项仍由实际采样位置决定，避免浮点边界偏移。
    const limit = final ? end + 1 : end - 16;
    const capacity = Math.max(0, Math.ceil(limit / this.ratio) - this.nextOutput + 1);
    const values = new Float32Array(capacity);
    let count = 0;
    while (this.nextOutput * this.ratio < limit) {
      const position = this.nextOutput * this.ratio;
      const base = Math.floor(position);
      const kernel = this.kernelAt(position - base);
      const start = base - this.pendingStart - 15;
      const stop = Math.min(32, this.pending.length - start);
      let sum = 0;
      for (let k = Math.max(0, -start); k < stop; k += 1) {
        sum += this.pending[start + k]! * kernel[k]!;
      }
      values[count++] = sum;
      this.nextOutput += 1;
    }
    const keepFrom = Math.max(this.pendingStart, Math.floor(this.nextOutput * this.ratio) - 17);
    const drop = keepFrom - this.pendingStart;
    if (drop > 0) {
      this.pending = this.pending.slice(drop);
      this.pendingStart += drop;
    }
    return values.subarray(0, count);
  }
}
