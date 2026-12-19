/**
 * 等响度对齐增益。
 */

/** 增益上下限（dB）。 */
const MIN_GAIN_DB = -24;
const MAX_GAIN_DB = 24;

/**
 * 计算等响度增益：gainDb = lufsA - lufsB，钳制在 ±24 dB。
 *
 * @param lufsA 原声 LUFS
 * @param lufsB 处理后 LUFS
 * @returns 增益 dB；任一为 -Infinity 时返回 0
 */
export function computeMatchGainDb(lufsA: number, lufsB: number): number {
  if (!Number.isFinite(lufsA) || !Number.isFinite(lufsB)) {
    return 0;
  }
  return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, lufsA - lufsB));
}
