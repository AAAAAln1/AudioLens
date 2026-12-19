/**
 * 饱和（Phase 13）：tanh / tube / tape 三种曲线，支持 1×/2×/4× 过采样与 DC 阻断。
 */
import { AudioLensError } from "../errors";

/** 设置。 */
export interface SaturationSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 类型。 */
  readonly type: "tanh" | "tube" | "tape";
  /** 驱动 dB。 */
  readonly driveDb: number;
  /** 干湿比 0–1。 */
  readonly mix: number;
  /** 过采样倍数。 */
  readonly oversampling: 1 | 2 | 4;
}

/** 结果。 */
export interface SaturationResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
}

/** 查表范围（|x| ≥ 6 时 tanh 与 1 的差 < 1.3e-5）。 */
const TANH_MAX = 6;

/** 查表分辨率。 */
const TANH_TABLE_SIZE = 4096;

/** 查表步长。 */
const TANH_STEP = TANH_MAX / TANH_TABLE_SIZE;

/** tanh 查表（线性插值，误差 < 3e-7；饱和区误差 < 1.3e-5）。 */
const TANH_TABLE: Float64Array = (() => {
  const table = new Float64Array(TANH_TABLE_SIZE + 1);
  for (let index = 0; index <= TANH_TABLE_SIZE; index += 1) {
    table[index] = Math.tanh(index * TANH_STEP);
  }
  return table;
})();

/**
 * 快速 tanh：查表 + 线性插值，显著低于 Math.tanh 的调用开销。
 *
 * @param value 输入
 * @returns tanh 近似值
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
 * 波形整形函数。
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

/**
 * 应用饱和。
 *
 * @param channels 输入声道（不修改）
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applySaturation(
  channels: readonly Float32Array[],
  settings: SaturationSettings,
  signal?: AbortSignal,
): SaturationResult {
  if (!settings.enabled || settings.mix <= 0) {
    return { samples: channels.map((channel) => channel.slice()), warnings: [] };
  }
  const drive = Math.pow(10, Math.max(0, Math.min(12, settings.driveDb)) / 20);
  const mix = Math.max(0, Math.min(1, settings.mix));
  const factor = settings.oversampling === 4 ? 4 : settings.oversampling === 2 ? 2 : 1;
  const warnings: string[] = [];
  let inputPeak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      inputPeak = Math.max(inputPeak, Math.abs(channel[i] ?? 0));
    }
  }
  let processed = channels.map((channel) => {
    const output = new Float32Array(channel.length);
    let previousInput = 0;
    let previousOutput = 0;
    if (factor === 1) {
      // 1× 无过采样：跳过中间缓冲，逐采样整形并按 Float32 舍入，结果与原路径逐位一致。
      for (let i = 0; i < channel.length; i += 1) {
        if ((i & 32767) === 0 && signal?.aborted) {
          throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
        }
        const dry = channel[i] ?? 0;
        const wet = Math.fround(shape(dry * drive, settings.type));
        const mixed = dry * (1 - mix) + wet * mix;
        const blocked = mixed - previousInput + 0.995 * previousOutput;
        previousInput = mixed;
        previousOutput = blocked;
        output[i] = blocked;
      }
      return output;
    }
    const upsampled = new Float64Array(channel.length * factor);
    for (let i = 0; i < channel.length; i += 1) {
      const current = channel[i] ?? 0;
      const next = channel[Math.min(channel.length - 1, i + 1)] ?? current;
      for (let sub = 0; sub < factor; sub += 1) {
        const fraction = sub / factor;
        upsampled[i * factor + sub] = current + (next - current) * fraction;
      }
    }
    for (let i = 0; i < upsampled.length; i += 1) {
      if ((i & 32767) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      upsampled[i] = shape((upsampled[i] ?? 0) * drive, settings.type);
    }
    const downsampled = new Float32Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      let sum = 0;
      for (let sub = 0; sub < factor; sub += 1) {
        sum += upsampled[i * factor + sub] ?? 0;
      }
      downsampled[i] = sum / factor;
    }
    for (let i = 0; i < channel.length; i += 1) {
      const dry = channel[i] ?? 0;
      const wet = downsampled[i] ?? 0;
      const mixed = dry * (1 - mix) + wet * mix;
      const blocked = mixed - previousInput + 0.995 * previousOutput;
      previousInput = mixed;
      previousOutput = blocked;
      output[i] = blocked;
    }
    return output;
  });
  let outputPeak = 0;
  for (const channel of processed) {
    for (let i = 0; i < channel.length; i += 1) {
      outputPeak = Math.max(outputPeak, Math.abs(channel[i] ?? 0));
    }
  }
  const limit = inputPeak * Math.pow(10, 2 / 20);
  if (outputPeak > limit && outputPeak > 0) {
    const scale = limit / outputPeak;
    processed = processed.map((channel) => {
      const scaled = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) {
        scaled[i] = (channel[i] ?? 0) * scale;
      }
      return scaled;
    });
    warnings.push("SATURATION_PEAK_LIMITED");
  }
  return { samples: processed, warnings };
}
