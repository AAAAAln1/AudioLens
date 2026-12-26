/**
 * 17 段频段能量、偏差、平均频谱、hf_cutoff 与共振检测。
 *
 * 单声道基准：mono = (left + right) / 2；单声道输入直接使用原数组。
 * 跨帧聚合使用能量加权（功率求和），禁止算术平均与丢弃低能量帧。
 */
import referenceCurve from "../../../config/reference-curve.json";
import { fftRealInto, sqrtHann } from "./fft";

/** 17 段边界（Hz），来自 config/reference-curve.json。 */
export const BAND_EDGES_HZ: readonly number[] = referenceCurve.bandEdgesHz;

/** 频段数量。 */
export const BAND_COUNT = 17;

/** 单声道化：双声道取平均，单声道直接复制。 */
export function toMono(channels: readonly (Float32Array | Float64Array)[]): Float32Array {
  const first = channels[0];
  if (!first) {
    return new Float32Array(0);
  }
  if (channels.length === 1) {
    return first instanceof Float32Array ? first.slice() : Float32Array.from(first);
  }
  const second = channels[1];
  if (!second) {
    return first instanceof Float32Array ? first.slice() : Float32Array.from(first);
  }
  const length = Math.min(first.length, second.length);
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    mono[i] = ((first[i] ?? 0) + (second[i] ?? 0)) / 2;
  }
  return mono;
}

/**
 * 计算能量加权的平均功率谱（流式逐帧累加，不保留帧数组）。
 *
 * @param channels 声道数组
 * @param fftSize FFT 长度
 * @returns 长度 fftSize/2+1 的平均功率谱
 */
export function averagePowerSpectrum(channels: readonly (Float32Array | Float64Array)[], fftSize = 4096): Float64Array {
  const mono = toMono(channels);
  const hopSize = fftSize / 4;
  const padLeft = fftSize - hopSize;
  const paddedLength = padLeft + mono.length + fftSize;
  const window = sqrtHann(fftSize);
  const bins = fftSize / 2 + 1;
  const result = new Float64Array(bins);
  let frameCount = 0;
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  for (let start = 0; start < paddedLength; start += hopSize) {
    frameCount += 1;
    const offset = start - padLeft;
    // 纯补零尾帧只参与归一化，功率贡献为零。
    if (offset >= mono.length) continue;
    const first = Math.max(0, Math.ceil(-offset));
    const end = Math.min(fftSize, Math.ceil(mono.length - offset));
    // 直接在实部加窗，仅清除上一帧变换后落在补零区的值。
    if (first > 0) real.fill(0, 0, first);
    if (end < fftSize) real.fill(0, end);
    for (let i = first; i < end; i += 1) {
      real[i] = (mono[offset + i] ?? 0) * window[i]!;
    }
    fftRealInto(real, real, imag);
    for (let k = 0; k < bins; k += 1) {
      const re = real[k] ?? 0;
      const im = imag[k] ?? 0;
      result[k] = (result[k] ?? 0) + re * re + im * im;
    }
  }
  if (frameCount === 0) {
    return result;
  }
  let windowPower = 0;
  for (let i = 0; i < fftSize; i += 1) {
    const value = window[i] ?? 0;
    windowPower += value * value;
  }
  const scale = 1 / (frameCount * windowPower);
  for (let k = 0; k < bins; k += 1) {
    result[k] = (result[k] ?? 0) * scale;
  }
  return result;
}

/**
 * 计算平均幅度谱。
 *
 * @param channels 声道数组
 * @param fftSize FFT 长度
 * @returns 长度 fftSize/2+1 的平均幅度谱
 */
export function averageMagnitudeSpectrum(
  channels: readonly (Float32Array | Float64Array)[],
  fftSize = 4096,
): Float64Array {
  const power = averagePowerSpectrum(channels, fftSize);
  const magnitude = new Float64Array(power.length);
  for (let i = 0; i < power.length; i += 1) {
    magnitude[i] = Math.sqrt(Math.max(power[i] ?? 0, 0));
  }
  return magnitude;
}

/**
 * 把平均功率谱聚合到 17 段（按频点带宽重叠比例加权）。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 各段能量（相对总能量的线性比例）
 */
export function bandPowerFractions(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  fftSize = 4096,
): Float64Array {
  return bandPowerFractionsFromPower(averagePowerSpectrum(channels, fftSize), sampleRate, fftSize);
}

/**
 * 由平均功率谱计算 17 段能量比例。
 *
 * @param power 平均功率谱
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 各段能量（相对总能量的线性比例）
 */
export function bandPowerFractionsFromPower(power: Float64Array, sampleRate: number, fftSize: number): Float64Array {
  const binWidth = sampleRate / fftSize;
  const bands = new Float64Array(BAND_COUNT);
  let total = 0;
  for (let k = 0; k < power.length; k += 1) {
    const p = power[k] ?? 0;
    total += p;
    const binLow = Math.max(0, k * binWidth - binWidth / 2);
    const binHigh = Math.min(sampleRate / 2, k * binWidth + binWidth / 2);
    const span = binHigh - binLow;
    if (span <= 0) {
      continue;
    }
    for (let b = 0; b < BAND_COUNT; b += 1) {
      const bandLow = BAND_EDGES_HZ[b] ?? 0;
      const bandHigh = BAND_EDGES_HZ[b + 1] ?? sampleRate / 2;
      const overlap = Math.max(0, Math.min(binHigh, bandHigh) - Math.max(binLow, bandLow));
      if (overlap > 0) {
        bands[b] = (bands[b] ?? 0) + p * (overlap / span);
      }
    }
  }
  if (total > 0) {
    for (let b = 0; b < BAND_COUNT; b += 1) {
      bands[b] = (bands[b] ?? 0) / total;
    }
  }
  return bands;
}

/**
 * 计算 17 段能量相对总能量的 dB。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 17 段 dB；总能量为 0 时全部为 -120
 */
export function bandEnergyDb(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  fftSize = 4096,
): Float64Array {
  return bandEnergyDbFromPower(averagePowerSpectrum(channels, fftSize), sampleRate, fftSize);
}

/**
 * 由平均功率谱计算 17 段能量 dB。
 *
 * @param power 平均功率谱
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 17 段 dB；总能量为 0 时全部为 -120
 */
export function bandEnergyDbFromPower(power: Float64Array, sampleRate: number, fftSize: number): Float64Array {
  const fractions = bandPowerFractionsFromPower(power, sampleRate, fftSize);
  const result = new Float64Array(BAND_COUNT);
  let anyEnergy = false;
  for (let i = 0; i < BAND_COUNT; i += 1) {
    if ((fractions[i] ?? 0) > 0) {
      anyEnergy = true;
      break;
    }
  }
  for (let i = 0; i < BAND_COUNT; i += 1) {
    if (!anyEnergy) {
      result[i] = -120;
      continue;
    }
    const value = fractions[i] ?? 0;
    result[i] = value <= 0 ? -120 : 10 * Math.log10(value);
  }
  return result;
}

/**
 * 计算任意频率区间的平均能量密度（dB，相对总能量）。
 *
 * @param energyDb 17 段能量 dB
 * @param lowHz 区间下界
 * @param highHz 区间上界
 * @returns 区间平均密度 dB
 */
export function rangeMeanDb(energyDb: Float64Array, lowHz: number, highHz: number): number {
  if (!(highHz > lowHz)) {
    return -120;
  }
  let totalPower = 0;
  for (let b = 0; b < BAND_COUNT; b += 1) {
    const bandLow = BAND_EDGES_HZ[b] ?? 0;
    const bandHigh = BAND_EDGES_HZ[b + 1] ?? 0;
    const width = bandHigh - bandLow;
    if (width <= 0) {
      continue;
    }
    const overlap = Math.max(0, Math.min(highHz, bandHigh) - Math.max(lowHz, bandLow));
    if (overlap <= 0) {
      continue;
    }
    const linear = Math.pow(10, (energyDb[b] ?? -120) / 10) * (overlap / width);
    totalPower += linear;
  }
  const meanPower = totalPower / (highHz - lowHz);
  if (meanPower <= 0) {
    return -120;
  }
  return 10 * Math.log10(meanPower);
}

/**
 * 计算参考曲线的区间平均能量密度（dB，相对参考总能量）。
 *
 * @param referenceDb 17 段参考曲线
 * @param lowHz 区间下界
 * @param highHz 区间上界
 * @returns 参考区间平均密度 dB
 */
export function referenceRangeMeanDb(referenceDb: Float64Array, lowHz: number, highHz: number): number {
  if (!(highHz > lowHz)) {
    return -120;
  }
  let totalReference = 0;
  for (let b = 0; b < BAND_COUNT; b += 1) {
    totalReference += Math.pow(10, (referenceDb[b] ?? -120) / 10);
  }
  if (totalReference <= 0) {
    return -120;
  }
  let power = 0;
  for (let b = 0; b < BAND_COUNT; b += 1) {
    const bandLow = BAND_EDGES_HZ[b] ?? 0;
    const bandHigh = BAND_EDGES_HZ[b + 1] ?? 0;
    const width = bandHigh - bandLow;
    if (width <= 0) {
      continue;
    }
    const overlap = Math.max(0, Math.min(highHz, bandHigh) - Math.max(lowHz, bandLow));
    if (overlap <= 0) {
      continue;
    }
    power += Math.pow(10, (referenceDb[b] ?? -120) / 10) * (overlap / width);
  }
  const mean = power / (highHz - lowHz) / totalReference;
  if (mean <= 0) {
    return -120;
  }
  return 10 * Math.log10(mean);
}

/**
 * 计算按参考曲线均值对齐后的 17 段实测曲线。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @param referenceDb 17 段参考曲线
 * @param fftSize FFT 长度
 * @returns 与参考曲线同尺度的实测曲线
 */
export function bandDeviationDb(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  referenceDb: Float64Array,
  fftSize = 4096,
): Float64Array {
  return bandDeviationFromEnergy(bandEnergyDb(channels, sampleRate, fftSize), referenceDb);
}

/**
 * 由 17 段实测能量计算按参考曲线均值对齐的曲线。
 *
 * @param measured 17 段实测能量 dB
 * @param referenceDb 17 段参考曲线
 * @returns 与参考曲线同尺度的曲线
 */
export function bandDeviationFromEnergy(measured: Float64Array, referenceDb: Float64Array): Float64Array {
  let measuredSum = 0;
  let referenceSum = 0;
  let valid = 0;
  for (let b = 0; b < BAND_COUNT; b += 1) {
    const value = measured[b] ?? -120;
    if (value <= -119) {
      continue;
    }
    measuredSum += value;
    referenceSum += referenceDb[b] ?? 0;
    valid += 1;
  }
  if (valid === 0) {
    return new Float64Array(BAND_COUNT);
  }
  const offset = measuredSum / valid - referenceSum / valid;
  const result = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b += 1) {
    result[b] = (measured[b] ?? -120) - offset;
  }
  return result;
}

/**
 * 从平均幅度谱估计高频上限。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 高频上限 Hz；无法找到时返回 0
 */
export function findHfCutoff(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  fftSize = 4096,
): number {
  return findHfCutoffFromMagnitude(averageMagnitudeSpectrum(channels, fftSize), sampleRate, fftSize);
}

/**
 * 由平均幅度谱估计高频上限。
 *
 * @param magnitude 平均幅度谱
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 高频上限 Hz；无法找到时返回 0
 */
export function findHfCutoffFromMagnitude(magnitude: Float64Array, sampleRate: number, fftSize: number): number {
  const binWidth = sampleRate / fftSize;
  const maxBin = Math.min(magnitude.length - 1, Math.floor(20000 / binWidth));
  const minBin = Math.ceil(20 / binWidth);
  let maxMagnitude = 0;
  for (let k = minBin; k <= maxBin; k += 1) {
    maxMagnitude = Math.max(maxMagnitude, magnitude[k] ?? 0);
  }
  if (maxMagnitude <= 0) {
    return 0;
  }
  const threshold = maxMagnitude * Math.pow(10, -60 / 20);
  for (let k = maxBin; k >= minBin; k -= 1) {
    if ((magnitude[k] ?? 0) > threshold) {
      return k * binWidth;
    }
  }
  return 0;
}

/**
 * 在 40–300Hz 内检测共振峰。
 *
 * @param channels 声道数组
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 共振列表
 */
export function findResonances(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  fftSize = 4096,
): Array<{ frequencyHz: number; gainDb: number; q: number }> {
  return findResonancesFromMagnitude(averageMagnitudeSpectrum(channels, fftSize), sampleRate, fftSize);
}

/**
 * 由平均幅度谱在 40–300Hz 内检测共振峰。
 *
 * @param magnitude 平均幅度谱
 * @param sampleRate 采样率
 * @param fftSize FFT 长度
 * @returns 共振列表
 */
export function findResonancesFromMagnitude(
  magnitude: Float64Array,
  sampleRate: number,
  fftSize: number,
): Array<{ frequencyHz: number; gainDb: number; q: number }> {
  const binWidth = sampleRate / fftSize;
  const minBin = Math.ceil(40 / binWidth);
  const maxBin = Math.min(magnitude.length - 2, Math.floor(300 / binWidth));
  if (maxBin - minBin < 4) {
    return [];
  }
  const levels = new Float64Array(maxBin - minBin + 1);
  for (let k = minBin; k <= maxBin; k += 1) {
    levels[k - minBin] = 20 * Math.log10(Math.max(magnitude[k] ?? 0, 1e-12));
  }
  const sorted = Array.from(levels).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? -240;
  const results: Array<{ frequencyHz: number; gainDb: number; q: number }> = [];
  for (let k = minBin + 1; k <= maxBin - 1; k += 1) {
    const current = 20 * Math.log10(Math.max(magnitude[k] ?? 0, 1e-12));
    const leftLevel = 20 * Math.log10(Math.max(magnitude[k - 1] ?? 0, 1e-12));
    const rightLevel = 20 * Math.log10(Math.max(magnitude[k + 1] ?? 0, 1e-12));
    if (!(current > leftLevel && current >= rightLevel)) {
      continue;
    }
    const denominator = leftLevel - 2 * current + rightLevel;
    const delta = denominator === 0 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (leftLevel - rightLevel)) / denominator));
    const frequencyHz = (k + delta) * binWidth;
    const gainDb = current - median;
    const targetAmplitude = (magnitude[k] ?? 0) * Math.pow(10, -3 / 20);
    let leftBin = k;
    while (leftBin > minBin && (magnitude[leftBin] ?? 0) > targetAmplitude) {
      leftBin -= 1;
    }
    let rightBin = k;
    while (rightBin < maxBin && (magnitude[rightBin] ?? 0) > targetAmplitude) {
      rightBin += 1;
    }
    if (leftBin === minBin || rightBin === maxBin) {
      continue;
    }
    const leftFreq = leftBin * binWidth;
    const rightFreq = rightBin * binWidth;
    const bandwidth = rightFreq - leftFreq;
    if (bandwidth <= 0) {
      continue;
    }
    const q = frequencyHz / bandwidth;
    if (gainDb > 3.5 && q > 3.5) {
      results.push({ frequencyHz, gainDb, q });
    }
  }
  return results;
}
