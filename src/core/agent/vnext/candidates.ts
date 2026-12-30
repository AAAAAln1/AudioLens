/**
 * 候选与指标摘要：不可变 ID、相对冻结基线的完整补丁、有效状态指纹与 PCM 差异。
 */
import type { MeasurementResult } from "../../measure/types";
import type { ParamState } from "../../params/types";

/** 候选状态。 */
export type CandidateStatus = "ready" | "failed" | "stale";

/** 指标摘要（只保留可比较的有限数值）。 */
export interface MetricSummary {
  readonly lufs: number;
  readonly truePeakDbtp: number;
  readonly peakDb: number;
  readonly crestDb: number;
  readonly harshDb: number;
  readonly mudDb: number;
  readonly snrDb: number;
  readonly sibilanceRatio: number;
  readonly sideMidDb: number;
  readonly clippingCount: number;
}

/** 有效参数变更。 */
export interface EffectiveChange {
  readonly key: string;
  readonly before: unknown;
  readonly after: unknown;
}

/** 候选摘要（可序列化、可展示；PCM 句柄只在内存中另存）。 */
export interface CandidateSummary {
  readonly id: string;
  readonly parentId: string | null;
  readonly source: "model" | "skill" | "offline" | "preference" | "legacy";
  readonly target: string;
  readonly protections: readonly string[];
  readonly patch: Readonly<Record<string, unknown>>;
  readonly effectiveChanges: readonly EffectiveChange[];
  readonly paramsFingerprint: string;
  readonly clipId: string;
  readonly rendererVersion: string;
  readonly monitorGainDb: number | null;
  readonly equalLoudness: boolean;
  readonly status: CandidateStatus;
  readonly failureCode?: string;
  readonly failureMessage?: string;
  readonly remeasure: {
    readonly dry: MetricSummary;
    readonly variant: MetricSummary;
    readonly delta: Readonly<Record<string, number>>;
  } | null;
}

function finite(value: unknown, fallback = -120): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 提取可比较指标摘要。
 *
 * @param measurement 测量结果
 * @returns 摘要
 */
export function metricSummary(measurement: MeasurementResult): MetricSummary {
  return {
    lufs: finite(measurement.lufs),
    truePeakDbtp: finite(measurement.truePeakDbtp),
    peakDb: finite(measurement.peakDb),
    crestDb: finite(measurement.crestDb),
    harshDb: finite(measurement.harshDb),
    mudDb: finite(measurement.mudDb),
    snrDb: finite(measurement.repair?.snrDb),
    sibilanceRatio: finite(measurement.repair?.sibilanceRatio, 0),
    sideMidDb: finite(measurement.sideMidDb),
    clippingCount: finite(measurement.clipping?.count, 0),
  };
}

/**
 * 计算指标差量。
 *
 * @param dry 原声
 * @param variant 版本
 * @returns 差量
 */
export function metricDelta(dry: MetricSummary, variant: MetricSummary): Record<string, number> {
  const keys: (keyof MetricSummary)[] = [
    "lufs",
    "truePeakDbtp",
    "peakDb",
    "crestDb",
    "harshDb",
    "mudDb",
    "snrDb",
    "sibilanceRatio",
    "sideMidDb",
  ];
  const output: Record<string, number> = {};
  for (const key of keys) {
    const value = variant[key] - dry[key];
    output[key] = Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
  }
  return output;
}

/** 稳定序列化。 */
export function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** FNV-1a 32 位字符串哈希（确定性，仅用于指纹）。 */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * 有效参数值到指纹（仅 value，不含来源理由）。
 *
 * @param params 参数状态
 * @returns 指纹
 */
export function paramsFingerprint(params: ParamState): string {
  const values: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(params)) {
    values[key] = entry.value;
  }
  return hashText(stableSerialize(values));
}

/**
 * 计算相对基线的有效差异。
 *
 * @param base 冻结基线
 * @param effective 候选有效状态
 * @returns 差异列表
 */
export function diffEffective(base: ParamState, effective: ParamState): EffectiveChange[] {
  const changes: EffectiveChange[] = [];
  const keys = new Set([...Object.keys(base), ...Object.keys(effective)]);
  for (const key of [...keys].sort()) {
    const before = base[key]?.value;
    const after = effective[key]?.value;
    if (stableSerialize(before) !== stableSerialize(after)) {
      changes.push({ key, before: before ?? null, after: after ?? null });
    }
  }
  return changes;
}

/**
 * PCM 指纹（Float32 位模式，确定性）。
 *
 * @param samples 每声道样本
 * @returns 指纹
 */
export function pcmFingerprint(samples: readonly Float32Array[]): string {
  let hash = 0x811c9dc5;
  const view = new DataView(new ArrayBuffer(4));
  for (const channel of samples) {
    for (let index = 0; index < channel.length; index += 1) {
      view.setFloat32(0, channel[index]!, true);
      for (let byte = 0; byte < 4; byte += 1) {
        hash ^= view.getUint8(byte);
        hash = Math.imul(hash, 0x01000193);
      }
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * 两段样本是否逐位相同（声道、长度一致）。
 *
 * @param left 样本 A
 * @param right 样本 B
 * @returns 是否相同
 */
export function pcmEquals(left: readonly Float32Array[], right: readonly Float32Array[]): boolean {
  if (left.length !== right.length) return false;
  for (let channel = 0; channel < left.length; channel += 1) {
    const a = left[channel]!;
    const b = right[channel]!;
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
  }
  return true;
}

/**
 * 两段样本最大绝对差。
 *
 * @param left 样本 A
 * @param right 样本 B
 * @returns 最大差；长度不一致时为 Infinity
 */
export function maxPcmDiff(left: readonly Float32Array[], right: readonly Float32Array[]): number {
  if (left.length !== right.length) return Infinity;
  let max = 0;
  for (let channel = 0; channel < left.length; channel += 1) {
    const a = left[channel]!;
    const b = right[channel]!;
    if (a.length !== b.length) return Infinity;
    for (let index = 0; index < a.length; index += 1) {
      const diff = Math.abs(a[index]! - b[index]!);
      if (diff > max) max = diff;
    }
  }
  return max;
}

/**
 * 判断样本是否含非有限值。
 *
 * @param samples 样本
 * @returns 是否含非有限值
 */
export function hasNonFinite(samples: readonly Float32Array[]): boolean {
  for (const channel of samples) {
    for (let index = 0; index < channel.length; index += 1) {
      if (!Number.isFinite(channel[index]!)) return true;
    }
  }
  return false;
}

/**
 * 判断候选是否触碰保护键。
 *
 * @param base 冻结基线
 * @param effective 有效状态
 * @param protections 保护键列表
 * @returns 被改动的保护键
 */
export function protectedViolations(base: ParamState, effective: ParamState, protections: readonly string[]): string[] {
  return prototypesOf(protections).filter((key) => {
    const before = base[key]?.value;
    const after = effective[key]?.value;
    return stableSerialize(before) !== stableSerialize(after);
  });
}

function prototypesOf(keys: readonly string[]): string[] {
  return [...new Set(keys)];
}
