/**
 * 四分频向上压缩（Linkwitz-Riley 4 阶分频 + 双时间常数包络）。
 */
import { highPass, lowPass, type BiquadCoefficients } from "../dsp/biquad";
import { AudioLensError } from "../errors";

/** 动态设置。 */
export interface DynamicsSettings {
  /** 是否启用。 */
  readonly enabled: boolean;
  /** 阈值 dBFS。 */
  readonly thresholdDb: number;
  /** 最大提升 dB。 */
  readonly maxBoostDb: number;
  /** 压缩比。 */
  readonly ratio: number;
  /** 启动采样点。 */
  readonly attackSamples: number;
  /** 释放采样点。 */
  readonly releaseSamples: number;
  /** 频段数量：1 或 4。 */
  readonly bandCount: 1 | 4;
  /** 分频点（前 3 项有效）。 */
  readonly crossoverHz: readonly number[];
  /** 前瞻采样点。 */
  readonly lookaheadSamples: number;
  /** 立体声联动。 */
  readonly stereoLink: boolean;
}

/** 动态处理结果。 */
export interface DynamicsResult {
  /** 处理后的声道。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
}

/**
 * 生成 LR4 低通级联（两个相同 Q=0.7071 的二阶节）。
 *
 * @param sampleRate 采样率
 * @param frequency 分频点
 * @returns 系数列表
 */
function lr4LowPass(sampleRate: number, frequency: number): BiquadCoefficients[] {
  return [lowPass(sampleRate, frequency, 0.7071), lowPass(sampleRate, frequency, 0.7071)];
}

/**
 * 生成 LR4 高通级联。
 *
 * @param sampleRate 采样率
 * @param frequency 分频点
 * @returns 系数列表
 */
function lr4HighPass(sampleRate: number, frequency: number): BiquadCoefficients[] {
  return [highPass(sampleRate, frequency, 0.7071), highPass(sampleRate, frequency, 0.7071)];
}

/** 保留有效分频点，将越界点均匀放在最后一个有效点与奈奎斯特频率之间。 */
function dynamicsCrossovers(sampleRate: number, frequencies: readonly number[]): [number, number, number] {
  const [first = 200, second = 2000, third = 8000] = frequencies;
  if (!(0 < first && first < second && second < third && Number.isFinite(third))) {
    throw new AudioLensError("DSP_UNSTABLE_FILTER", "动态分频点必须为有限正数且严格递增");
  }
  const nyquist = sampleRate / 2;
  if (third < nyquist) {
    return [first, second, third];
  }
  if (second < nyquist) {
    return [first, second, (second + nyquist) / 2];
  }
  if (first < nyquist) {
    const step = (nyquist - first) / 3;
    return [first, first + step, first + 2 * step];
  }
  return [nyquist / 4, nyquist / 2, (3 * nyquist) / 4];
}

/**
 * 计算单个频段的滤波级联（按 band 索引）。
 *
 * @param sampleRate 采样率
 * @param settings 设置
 * @param bandIndex 频段索引（0–3）
 * @returns 级联系数
 */
export function bandFilters(sampleRate: number, settings: DynamicsSettings, bandIndex: number): BiquadCoefficients[] {
  const [first, second, third] = dynamicsCrossovers(sampleRate, settings.crossoverHz);
  if (bandIndex === 0) {
    return lr4LowPass(sampleRate, first);
  }
  if (bandIndex === 1) {
    return [...lr4HighPass(sampleRate, first), ...lr4LowPass(sampleRate, second)];
  }
  if (bandIndex === 2) {
    return [...lr4HighPass(sampleRate, second), ...lr4LowPass(sampleRate, third)];
  }
  return lr4HighPass(sampleRate, third);
}

/** Biquad 状态（Direct Form II Transposed）。 */
interface BiquadState {
  z1: number;
  z2: number;
}

/**
 * 对缓冲区原地执行级联 Biquad，状态跨块延续。
 *
 * @param buffer 缓冲区
 * @param sections 系数
 * @param states 状态
 */
function runSectionsInPlace(
  buffer: Float32Array,
  sections: readonly BiquadCoefficients[],
  states: readonly BiquadState[],
): void {
  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const { b0, b1, b2, a1, a2 } = sections[sectionIndex] ?? { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
    const state = states[sectionIndex];
    if (!state) {
      continue;
    }
    let { z1, z2 } = state;
    for (let i = 0; i < buffer.length; i += 1) {
      const x = buffer[i] ?? 0;
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      buffer[i] = y;
    }
    state.z1 = z1;
    state.z2 = z2;
  }
}

/** 单频段压缩状态。 */
interface CompressState {
  readonly envelopes: Float64Array;
  readonly smoothedGain: Float64Array;
}

/**
 * 对单个频段块做向上压缩（原地），状态跨块延续。
 *
 * @param band 频段块（每声道，长度一致）
 * @param length 有效长度
 * @param settings 设置
 * @param state 跨块状态
 * @param gainTable 增益查表
 * @param signal 中止信号
 * @throws AudioLensError 中止
 */
function compressBlock(
  band: readonly Float32Array[],
  length: number,
  settings: DynamicsSettings,
  state: CompressState,
  gainTable: Float64Array,
  signal?: AbortSignal,
): void {
  const channelCount = band.length;
  const attackCoef = Math.exp(-1 / Math.max(1, settings.attackSamples));
  const releaseCoef = Math.exp(-1 / Math.max(1, settings.releaseSamples));
  const ratioFactor = 1 - 1 / Math.max(1, settings.ratio);
  const { envelopes, smoothedGain } = state;
  for (let i = 0; i < length; i += 1) {
    if ((i & 4095) === 0 && signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    const detectorIndex = Math.min(length - 1, i + Math.max(0, settings.lookaheadSamples));
    let sharedEnvelope = 0;
    for (let c = 0; c < channelCount; c += 1) {
      const channel = band[c];
      if (!channel) {
        continue;
      }
      const detector = Math.abs(channel[detectorIndex] ?? 0);
      let envelope = envelopes[c] ?? 0;
      if (detector <= envelope) {
        envelope = Math.max(detector, envelope * releaseCoef);
      } else {
        envelope = attackCoef * envelope + (1 - attackCoef) * detector;
      }
      envelopes[c] = envelope;
      sharedEnvelope = Math.max(sharedEnvelope, envelope);
    }
    if (settings.stereoLink) {
      for (let c = 0; c < channelCount; c += 1) {
        envelopes[c] = sharedEnvelope;
      }
    }
    for (let c = 0; c < channelCount; c += 1) {
      const envelope = envelopes[c] ?? 0;
      const envelopeDb = 20 * Math.log10(Math.max(envelope, 1e-6));
      let gainDb = 0;
      if (envelopeDb < settings.thresholdDb) {
        gainDb = Math.min(settings.maxBoostDb, (settings.thresholdDb - envelopeDb) * ratioFactor);
      }
      const smoothed = attackCoef * (smoothedGain[c] ?? 0) + (1 - attackCoef) * gainDb;
      smoothedGain[c] = smoothed;
      const channel = band[c];
      if (channel) {
        const gainIndex = smoothed <= 0 ? 0 : Math.min(gainTable.length - 1, Math.round(smoothed * 100));
        channel[i] = (channel[i] ?? 0) * (gainTable[gainIndex] ?? 1);
      }
    }
  }
}

/**
 * 应用四分频向上压缩。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 处理结果
 * @throws AudioLensError 中止
 */
export function applyDynamics(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: DynamicsSettings,
  signal?: AbortSignal,
): DynamicsResult {
  const warnings: string[] = [];
  const length = channels[0]?.length ?? 0;
  const channelCount = channels.length;
  const bandCount = settings.bandCount === 1 ? 1 : 4;
  const lookup = Math.max(0, settings.lookaheadSamples);
  // 前瞻会跨块读取未来样本：此时退化为整段处理，保证语义与逐采样实现一致。
  const blockSize = lookup > 0 ? Math.max(length, 1) : 48000;
  const summed: Float32Array[] = channels.map(() => new Float32Array(length));
  const sumBuffer: Float64Array[] = channels.map(() => new Float64Array(Math.min(blockSize, Math.max(length, 1))));
  const bandBuffer: Float32Array[] = channels.map(() => new Float32Array(Math.min(blockSize, Math.max(length, 1))));
  const maxGainDb = Math.max(0, settings.maxBoostDb);
  const gainTable = new Float64Array(Math.ceil(maxGainDb * 100) + 2);
  for (let index = 0; index < gainTable.length; index += 1) {
    gainTable[index] = Math.pow(10, index / 100 / 20);
  }
  // 每个频段、每个声道、每一级滤波维护跨块状态，保证与整段滤波一致。
  const sectionsByBand: BiquadCoefficients[][] = [];
  const filterStates: BiquadState[][][] = [];
  const compressStates: CompressState[] = [];
  for (let bandIndex = 0; bandIndex < bandCount; bandIndex += 1) {
    const sections = bandCount === 1 ? [] : bandFilters(sampleRate, settings, bandIndex);
    sectionsByBand.push(sections);
    filterStates.push(channels.map(() => sections.map(() => ({ z1: 0, z2: 0 }))));
    compressStates.push({
      envelopes: new Float64Array(channelCount),
      smoothedGain: new Float64Array(channelCount),
    });
  }

  for (let offset = 0; offset < length; offset += blockSize) {
    const blockLength = Math.min(blockSize, length - offset);
    for (const buffer of sumBuffer) {
      buffer.fill(0, 0, blockLength);
    }
    for (let bandIndex = 0; bandIndex < bandCount; bandIndex += 1) {
      const sections = sectionsByBand[bandIndex] ?? [];
      const states = filterStates[bandIndex] ?? [];
      const compressState = compressStates[bandIndex];
      if (!compressState) {
        continue;
      }
      for (let c = 0; c < channelCount; c += 1) {
        const source = channels[c];
        const target = bandBuffer[c];
        if (!source || !target) {
          continue;
        }
        for (let i = 0; i < blockLength; i += 1) {
          target[i] = source[offset + i] ?? 0;
        }
        runSectionsInPlace(target.subarray(0, blockLength), sections, states[c] ?? []);
      }
      compressBlock(bandBuffer, blockLength, settings, compressState, gainTable, signal);
      for (let c = 0; c < channelCount; c += 1) {
        const accumulator = sumBuffer[c];
        const source = bandBuffer[c];
        if (!accumulator || !source) {
          continue;
        }
        for (let i = 0; i < blockLength; i += 1) {
          accumulator[i] = (accumulator[i] ?? 0) + (source[i] ?? 0);
        }
      }
    }
    for (let c = 0; c < channelCount; c += 1) {
      const accumulator = sumBuffer[c];
      const target = summed[c];
      if (!accumulator || !target) {
        continue;
      }
      for (let i = 0; i < blockLength; i += 1) {
        target[offset + i] = accumulator[i] ?? 0;
      }
    }
  }
  let peak = 0;
  for (const channel of summed) {
    for (let i = 0; i < channel.length; i += 1) {
      peak = Math.max(peak, Math.abs(channel[i] ?? 0));
    }
  }
  if (peak > 1) {
    const scale = 1 / peak;
    for (const channel of summed) {
      for (let i = 0; i < channel.length; i += 1) {
        channel[i] = (channel[i] ?? 0) * scale;
      }
    }
    warnings.push("DYNAMICS_SUM_OVER");
  }
  return { samples: summed, warnings };
}
