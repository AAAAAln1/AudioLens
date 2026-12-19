/** 先裁剪窗口，再共享采样读取。各相位仍按抽头从左到右独立累加。 */
export function scanTruePeakWindow(
  samples: Float32Array | Float64Array,
  start: number,
  kernels: readonly Float64Array[],
  peak: number,
): number {
  const quarter = kernels[0]!;
  const half = kernels[1]!;
  const threeQuarters = kernels[2]!;
  const stop = Math.min(32, samples.length - start);
  let a = 0;
  let b = 0;
  let c = 0;
  for (let tap = Math.max(0, -start); tap < stop; tap += 1) {
    const sample = samples[start + tap]!;
    a += sample * quarter[tap]!;
    b += sample * half[tap]!;
    c += sample * threeQuarters[tap]!;
  }
  // 逐相比较，保留原有的 NaN 处理。
  if (Math.abs(a) > peak) peak = Math.abs(a);
  if (Math.abs(b) > peak) peak = Math.abs(b);
  if (Math.abs(c) > peak) peak = Math.abs(c);
  return peak;
}
