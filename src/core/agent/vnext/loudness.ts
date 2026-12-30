/**
 * 等响监听增益：以共同目标 T 只做衰减，保留至少 1 dB 真峰余量。
 *
 * 公式见验收规范 4.4：
 *   T = min(各 Lᵢ, 各 (Lᵢ − 1 − Pᵢ))
 *   gᵢ = T − Lᵢ dB（仅作用于监听节点，不写回预设或输出参数）
 */

/** 单版本响度读数。 */
export interface LoudnessReading {
  /** 积分响度 LUFS（有限值）。 */
  readonly lufs: number;
  /** 真峰值 dBTP（有限值）。 */
  readonly truePeakDbtp: number;
}

/** 监听增益计算结果。 */
export interface MonitorGainResult {
  /** 共同目标 T。 */
  readonly target: number;
  /** 各版本监听增益 dB（≤ 0）。 */
  readonly gainsDb: Readonly<Record<string, number>>;
  /** 是否可标为等响组。 */
  readonly matched: boolean;
  /** 不可标为等响的原因。 */
  readonly reason?: string;
}

/** 等响回测容差（LU）。 */
export const MATCH_TOLERANCE_LU = 0.5;

/** 监听补偿合理上限（dB）。 */
export const MAX_MATCH_DB = 24;

/** 真峰值余量（dB）。 */
export const PEAK_HEADROOM_DB = 1;

/**
 * 计算一组版本（含原声）的等响监听增益。
 *
 * @param entries 版本 → 响度读数
 * @returns 目标、增益与是否可用于学习
 */
export function computeMonitorGains(entries: Readonly<Record<string, LoudnessReading>>): MonitorGainResult {
  const ids = Object.keys(entries);
  if (ids.length === 0) return { target: 0, gainsDb: {}, matched: false, reason: "EMPTY_GROUP" };
  for (const id of ids) {
    const reading = entries[id]!;
    if (!Number.isFinite(reading.lufs) || !Number.isFinite(reading.truePeakDbtp)) {
      return { target: 0, gainsDb: {}, matched: false, reason: "INVALID_READING" };
    }
  }
  const target = Math.min(
    ...ids.map((id) => entries[id]!.lufs),
    ...ids.map((id) => entries[id]!.lufs - PEAK_HEADROOM_DB - entries[id]!.truePeakDbtp),
  );
  const gains: Record<string, number> = {};
  for (const id of ids) {
    const gain = target - entries[id]!.lufs;
    if (!Number.isFinite(gain) || gain > 0 || gain < -MAX_MATCH_DB) {
      return { target, gainsDb: {}, matched: false, reason: "OUT_OF_RANGE" };
    }
    gains[id] = gain;
  }
  return { target, gainsDb: gains, matched: true };
}

/**
 * 关闭相对匹配时（明确调响度、播客交付或“听实际音量”）整组使用相同保护衰减。
 *
 * @param entries 版本 → 响度读数
 * @returns 共同保护增益（≤ 0）
 */
export function protectionGainDb(entries: Readonly<Record<string, LoudnessReading>>): number {
  let peak = -Infinity;
  for (const reading of Object.values(entries)) {
    if (!Number.isFinite(reading.truePeakDbtp)) return 0;
    peak = Math.max(peak, reading.truePeakDbtp);
  }
  if (!Number.isFinite(peak)) return 0;
  return Math.min(0, -PEAK_HEADROOM_DB - peak);
}

/**
 * dB 转线性幅度（仅用于监听节点）。
 *
 * @param db 增益
 * @returns 线性幅度
 */
export function dbToLinear(db: number): number {
  return 10 ** (db / 20);
}

/**
 * 回测校验：实际响度差超过 0.5 LU 或读数无效时不得标为等响。
 *
 * @param readings 各版本回测读数
 * @returns 是否等响
 */
export function verifyMatched(readings: readonly LoudnessReading[]): boolean {
  if (
    readings.length < 2 ||
    readings.some((r) => r.lufs <= -70 || !Number.isFinite(r.truePeakDbtp) || r.truePeakDbtp > -PEAK_HEADROOM_DB + 1e-6)
  )
    return false;
  const values = readings.map((entry) => entry.lufs);
  if (values.some((value) => !Number.isFinite(value))) return false;
  return Math.max(...values) - Math.min(...values) <= MATCH_TOLERANCE_LU + 1e-9;
}
