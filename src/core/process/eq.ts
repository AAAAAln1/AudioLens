/**
 * 17 段闭环 EQ：PCHIP 曲线 + STFT 增益 + 迭代残差修正。
 */
import { BAND_EDGES_HZ, bandDeviationFromEnergy, bandEnergyDbFromPower } from "../dsp/bands";
import { fftRealInto, sqrtHann } from "../dsp/fft";
import { istft, stft } from "../dsp/stft";
import { AudioLensError } from "../errors";

/** EQ 设置。 */
export interface EqSettings {
  /** FFT 长度：2048/4096/8192。 */
  readonly fftSize: 2048 | 4096 | 8192;
  /** 迭代轮数，0–5。 */
  readonly iterations: number;
  /** 修正步长。 */
  readonly step: number;
  /** 平滑宽度（bin）。 */
  readonly smoothingBins: number;
  /** 只切不加。 */
  readonly onlyCut: boolean;
  /** 17 段最大提升。 */
  readonly maxBoostDb: readonly number[];
  /** 17 段最大衰减。 */
  readonly maxCutDb: readonly number[];
  /** 17 段目标曲线。 */
  readonly targetDb: readonly number[];
}

/** 单轮统计。 */
export interface EqIterationRecord {
  /** 轮次，0 表示初始修正。 */
  readonly iteration: number;
  /** 最大绝对残差。 */
  readonly maxAbsResidual: number;
  /** 平均绝对残差。 */
  readonly meanAbsResidual: number;
}

/** EQ 结果。 */
export interface EqResult {
  /** 处理后的声道。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: readonly string[];
  /** 轮次统计。 */
  readonly iterations: EqIterationRecord[];
}

/**
 * 计算 17 段中心频率（几何平均）。
 *
 * @returns 17 个中心频率
 */
function bandCenters(): number[] {
  const centers: number[] = [];
  for (let i = 0; i < BAND_EDGES_HZ.length - 1; i += 1) {
    const low = BAND_EDGES_HZ[i] ?? 20;
    const high = BAND_EDGES_HZ[i + 1] ?? 20000;
    centers.push(Math.sqrt(low * high));
  }
  return centers;
}

/**
 * Fritsch-Carlson PCHIP 斜率。
 *
 * @param x 自变量（递增）
 * @param y 因变量
 * @returns 各点斜率
 */
function pchipSlopes(x: readonly number[], y: readonly number[]): number[] {
  const n = x.length;
  const slopes: number[] = new Array<number>(n).fill(0);
  if (n < 2) {
    return slopes;
  }
  const intervalSlopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const h = (x[i + 1] ?? 0) - (x[i] ?? 0);
    intervalSlopes.push(h === 0 ? 0 : ((y[i + 1] ?? 0) - (y[i] ?? 0)) / h);
  }
  slopes[0] = intervalSlopes[0] ?? 0;
  slopes[n - 1] = intervalSlopes[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i += 1) {
    const previous = intervalSlopes[i - 1] ?? 0;
    const next = intervalSlopes[i] ?? 0;
    if (previous * next <= 0) {
      slopes[i] = 0;
      continue;
    }
    const hPrevious = (x[i] ?? 0) - (x[i - 1] ?? 0);
    const hNext = (x[i + 1] ?? 0) - (x[i] ?? 0);
    const w1 = 2 * hNext + hPrevious;
    const w2 = hNext + 2 * hPrevious;
    slopes[i] = (w1 + w2) / (w1 / previous + w2 / next);
  }
  return slopes;
}

/**
 * 把 17 段 dB 修正转换为每个 FFT bin 的线性增益。
 *
 * @param bandGainDb 17 段增益 dB
 * @param fftSize FFT 长度
 * @param sampleRate 采样率
 * @param smoothingBins 平滑宽度
 * @returns 长度 fftSize/2+1 的线性增益
 */
export function buildGainCurve(
  bandGainDb: readonly number[],
  fftSize: number,
  sampleRate: number,
  smoothingBins: number,
): Float64Array {
  const centers = bandCenters();
  const x = centers.map((frequency) => Math.log(frequency));
  const y = centers.map((_, index) => bandGainDb[index] ?? 0);
  const slopes = pchipSlopes(x, y);
  const bins = fftSize / 2 + 1;
  const gainDb = new Float64Array(bins);
  const binWidth = sampleRate / fftSize;
  for (let k = 0; k < bins; k += 1) {
    const frequency = Math.max(binWidth, k * binWidth);
    const coordinate = Math.log(frequency);
    let interval = 0;
    while (interval < x.length - 2 && coordinate > (x[interval + 1] ?? 0)) {
      interval += 1;
    }
    const x0 = x[interval] ?? 0;
    const x1 = x[interval + 1] ?? x0;
    const y0 = y[interval] ?? 0;
    const y1 = y[interval + 1] ?? y0;
    const m0 = slopes[interval] ?? 0;
    const m1 = slopes[interval + 1] ?? 0;
    const h = Math.max(1e-9, x1 - x0);
    const t = Math.max(0, Math.min(1, (coordinate - x0) / h));
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    gainDb[k] = h00 * y0 + h10 * h * m0 + h01 * y1 + h11 * h * m1;
  }
  if (smoothingBins > 0) {
    const half = Math.floor(smoothingBins / 2);
    const smoothed = new Float64Array(bins);
    for (let k = 0; k < bins; k += 1) {
      let sum = 0;
      let count = 0;
      for (let offset = -half; offset <= half; offset += 1) {
        const index = k + offset;
        if (index >= 0 && index < bins) {
          sum += gainDb[index] ?? 0;
          count += 1;
        }
      }
      smoothed[k] = count > 0 ? sum / count : 0;
    }
    for (let k = 0; k < bins; k += 1) {
      gainDb[k] = smoothed[k] ?? 0;
    }
  }
  const gain = new Float64Array(bins);
  for (let k = 0; k < bins; k += 1) {
    gain[k] = Math.pow(10, (gainDb[k] ?? 0) / 20);
  }
  return gain;
}

/**
 * 把 17 段 dB 增益应用到声道（静态 EQ）。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @param bandGainDb 17 段增益
 * @param smoothingBins 平滑宽度
 * @param signal 中止信号
 * @returns 新声道
 * @throws AudioLensError 中止
 */
export function applyBandGainDb(
  channels: readonly Float32Array[],
  sampleRate: number,
  fftSize: 2048 | 4096 | 8192,
  bandGainDb: readonly number[],
  smoothingBins = 0,
  signal?: AbortSignal,
): Float32Array[] {
  const gain = buildGainCurve(bandGainDb, fftSize, sampleRate, smoothingBins);
  return renderWithGain(channels, gain, fftSize, signal);
}

/**
 * 流式计算多声道帧功率谱，避免为长音频保存全部 STFT 帧。
 *
 * @param channels 声道
 * @param fftSize FFT 长度
 * @returns 平均功率谱与帧数
 */
function streamPower(
  channels: readonly Float32Array[],
  fftSize: number,
): { readonly power: Float64Array; readonly frameCount: number } {
  const hopSize = fftSize / 4;
  const padLeft = fftSize - hopSize;
  const bins = fftSize / 2 + 1;
  const length = channels[0]?.length ?? 0;
  const paddedLength = padLeft + length + fftSize;
  const frameCount = Math.ceil(paddedLength / hopSize);
  const channelCount = Math.max(1, channels.length);
  const power = new Float64Array(bins);
  const window = sqrtHann(fftSize);
  const frame = new Float64Array(fftSize);
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const sumReal = new Float64Array(bins);
  const sumImag = new Float64Array(bins);
  for (let index = 0; index < frameCount; index += 1) {
    sumReal.fill(0);
    sumImag.fill(0);
    const start = index * hopSize;
    for (const channel of channels) {
      frame.fill(0);
      for (let i = 0; i < fftSize; i += 1) {
        const paddedIndex = start + i;
        if (paddedIndex < padLeft) {
          continue;
        }
        const sourceIndex = paddedIndex - padLeft;
        if (sourceIndex >= length) {
          continue;
        }
        frame[i] = (channel[sourceIndex] ?? 0) * (window[i] ?? 0);
      }
      fftRealInto(frame, real, imag);
      for (let k = 0; k < bins; k += 1) {
        sumReal[k] = (sumReal[k] ?? 0) + (real[k] ?? 0);
        sumImag[k] = (sumImag[k] ?? 0) + (imag[k] ?? 0);
      }
    }
    for (let k = 0; k < bins; k += 1) {
      const re = (sumReal[k] ?? 0) / channelCount;
      const im = (sumImag[k] ?? 0) / channelCount;
      power[k] = (power[k] ?? 0) + re * re + im * im;
    }
  }
  if (frameCount > 0) {
    for (let k = 0; k < bins; k += 1) {
      power[k] = (power[k] ?? 0) / frameCount;
    }
  }
  return { power, frameCount };
}

/**
 * 分块施加频域增益并逆变换，内存占用与块大小相关而不是整段音频。
 *
 * 块间保留 2 倍 FFT 上下文的帧，只复制中间重建完整区域，保证与整段
 * OLA 结果一致。
 *
 * @param channels 输入声道（不修改）
 * @param gain 每 bin 线性增益
 * @param fftSize FFT 长度
 * @param signal 中止信号
 * @returns 处理后声道
 * @throws AudioLensError 中止
 */
function renderWithGain(
  channels: readonly Float32Array[],
  gain: Float64Array,
  fftSize: number,
  signal?: AbortSignal,
): Float32Array[] {
  const hopSize = fftSize / 4;
  const stride = hopSize * 128;
  const context = fftSize * 2;
  return channels.map((channel) => {
    const length = channel.length;
    const output = new Float32Array(length);
    for (let chunkStart = 0; chunkStart < length; chunkStart += stride) {
      if (signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      const from = Math.max(0, chunkStart - context);
      const to = Math.min(length, chunkStart + stride + context);
      const frames = stft(channel.subarray(from, to), fftSize);
      for (const frame of frames.frames) {
        for (let k = 0; k < gain.length; k += 1) {
          const multiplier = gain[k] ?? 1;
          frame.real[k] = (frame.real[k] ?? 0) * multiplier;
          frame.imag[k] = (frame.imag[k] ?? 0) * multiplier;
          const mirror = fftSize - k;
          if (k > 0 && mirror > gain.length - 1 && mirror < fftSize) {
            frame.real[mirror] = (frame.real[mirror] ?? 0) * multiplier;
            frame.imag[mirror] = (frame.imag[mirror] ?? 0) * multiplier;
          }
        }
      }
      const time = istft(frames);
      const validEnd = to >= length ? length : Math.min(length, chunkStart + stride);
      for (let index = chunkStart; index < validEnd; index += 1) {
        output[index] = time[index - from] ?? 0;
      }
    }
    return output;
  });
}

/**
 * 在指定线性增益下计算 17 段偏差。
 *
 * @param power 源平均功率谱
 * @param gain 每 bin 线性增益
 * @param target 目标曲线
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 17 段偏差
 */
function deviationWithGain(
  power: Float64Array,
  gain: Float64Array,
  target: Float64Array,
  sampleRate: number,
  fftSize: number,
): Float64Array {
  const filtered = new Float64Array(power.length);
  for (let k = 0; k < power.length; k += 1) {
    const multiplier = gain[k] ?? 1;
    filtered[k] = (power[k] ?? 0) * multiplier * multiplier;
  }
  return bandDeviationFromEnergy(bandEnergyDbFromPower(filtered, sampleRate, fftSize), target);
}

/**
 * 计算残差统计。
 *
 * @param target 目标曲线
 * @param measured 实测曲线
 * @returns 最大与平均绝对残差
 */
function residualStats(
  target: readonly number[],
  measured: readonly number[],
): {
  maxAbsResidual: number;
  meanAbsResidual: number;
} {
  let maxAbsResidual = 0;
  let sum = 0;
  for (let i = 0; i < target.length; i += 1) {
    const residual = Math.abs((target[i] ?? 0) - (measured[i] ?? 0));
    maxAbsResidual = Math.max(maxAbsResidual, residual);
    sum += residual;
  }
  return { maxAbsResidual, meanAbsResidual: sum / Math.max(1, target.length) };
}

/**
 * 执行闭环 EQ。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns EQ 结果
 * @throws AudioLensError 中止
 */
export function closedLoopEq(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: EqSettings,
  signal?: AbortSignal,
): EqResult {
  // 流式计算源功率谱与最终渲染，长音频不保留全部 STFT 帧。
  const source = streamPower(channels, settings.fftSize);
  const planned = eqGainForPower(source.power, sampleRate, settings, signal);
  const samples = renderWithGain(channels, planned.gain, settings.fftSize, signal);
  return { samples, warnings: planned.warnings, iterations: planned.records };
}

/**
 * 由平均功率谱计算闭环 EQ 的每 bin 线性增益（流式路径与整段共用）。
 *
 * @param sourcePower 平均功率谱
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 增益、警告与轮次记录
 * @throws AudioLensError 中止
 */
export function eqGainForPower(
  sourcePower: Float64Array,
  sampleRate: number,
  settings: EqSettings,
  signal?: AbortSignal,
): { readonly gain: Float64Array; readonly warnings: readonly string[]; readonly records: EqIterationRecord[] } {
  const warnings: string[] = [];
  const records: EqIterationRecord[] = [];
  const target = Float64Array.from(settings.targetDb);
  const fftSize = settings.fftSize;
  let measured = bandDeviationFromEnergy(bandEnergyDbFromPower(sourcePower, sampleRate, fftSize), target);
  const correction = new Float64Array(17);
  for (let i = 0; i < 17; i += 1) {
    const boost = settings.onlyCut ? 0 : (settings.maxBoostDb[i] ?? 0);
    const cut = settings.maxCutDb[i] ?? 0;
    const desired = (settings.targetDb[i] ?? 0) - (measured[i] ?? 0);
    correction[i] = Math.max(-cut, Math.min(boost, desired));
  }
  let gain = buildGainCurve(Array.from(correction), fftSize, sampleRate, settings.smoothingBins);

  for (let pass = 0; pass <= settings.iterations; pass += 1) {
    if (pass > 0) {
      measured = deviationWithGain(sourcePower, gain, target, sampleRate, fftSize);
      const residuals: number[] = [];
      for (let i = 0; i < 17; i += 1) {
        residuals.push((settings.targetDb[i] ?? 0) - (measured[i] ?? 0));
      }
      // 去除公共电平偏移：它只影响整体增益，会被对齐抵消，且会让已撞顶的参数失真。
      const meanResidual = residuals.reduce((sum, value) => sum + value, 0) / Math.max(1, residuals.length);
      for (let i = 0; i < 17; i += 1) {
        const boost = settings.onlyCut ? 0 : (settings.maxBoostDb[i] ?? 0);
        const cut = settings.maxCutDb[i] ?? 0;
        const residual = (residuals[i] ?? 0) - meanResidual;
        const updated = (correction[i] ?? 0) + settings.step * residual;
        correction[i] = Math.max(-cut, Math.min(boost, updated));
        if (Math.abs(residual) > 1.5) {
          const atCap = updated >= boost - 1e-9 || updated <= -cut + 1e-9;
          if (atCap) {
            warnings.push(`EQ_CAP_HIT_${i}`);
          }
        }
      }
      gain = buildGainCurve(Array.from(correction), fftSize, sampleRate, settings.smoothingBins);
    }
    const stats = residualStats(settings.targetDb, Array.from(measured));
    records.push({ iteration: pass, ...stats });
    if (signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
  }
  return { gain, warnings: Array.from(new Set(warnings)), records };
}
