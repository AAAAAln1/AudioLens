/**
 * 立体声测量：L/R 相关性与 Side/Mid 能量比。
 */

/** 立体声测量结果。 */
export interface StereoMeasurement {
  /** Pearson 相关系数，截断在 [-1, 1]；单声道为 1。 */
  readonly correlation: number;
  /** 20log10(rms(side)/rms(mid))；mid 为 0 时返回 -120。 */
  readonly sideMidDb: number;
}

/**
 * 计算立体声测量。
 *
 * @param channels 声道数组
 * @returns 立体声测量结果
 */
export function measureStereo(channels: readonly (Float32Array | Float64Array)[]): StereoMeasurement {
  if (channels.length < 2) {
    return { correlation: 1, sideMidDb: -120 };
  }
  const left = channels[0];
  const right = channels[1];
  if (!left || !right) {
    return { correlation: 1, sideMidDb: -120 };
  }
  const length = Math.min(left.length, right.length);
  if (length === 0) {
    return { correlation: 1, sideMidDb: -120 };
  }
  let meanLeft = 0;
  let meanRight = 0;
  for (let i = 0; i < length; i += 1) {
    meanLeft += left[i] ?? 0;
    meanRight += right[i] ?? 0;
  }
  meanLeft /= length;
  meanRight /= length;
  let covariance = 0;
  let varianceLeft = 0;
  let varianceRight = 0;
  let sideEnergy = 0;
  let midEnergy = 0;
  for (let i = 0; i < length; i += 1) {
    const l = (left[i] ?? 0) - meanLeft;
    const r = (right[i] ?? 0) - meanRight;
    covariance += l * r;
    varianceLeft += l * l;
    varianceRight += r * r;
    const side = ((left[i] ?? 0) - (right[i] ?? 0)) / 2;
    const mid = ((left[i] ?? 0) + (right[i] ?? 0)) / 2;
    sideEnergy += side * side;
    midEnergy += mid * mid;
  }
  let correlation = 1;
  if (varianceLeft > 0 && varianceRight > 0) {
    correlation = covariance / Math.sqrt(varianceLeft * varianceRight);
  }
  correlation = Math.max(-1, Math.min(1, correlation));
  const sideRms = Math.sqrt(sideEnergy / length);
  const midRms = Math.sqrt(midEnergy / length);
  let sideMidDb = -120;
  if (midRms > 0 && sideRms > 0) {
    sideMidDb = 20 * Math.log10(sideRms / midRms);
  }
  return { correlation, sideMidDb };
}
