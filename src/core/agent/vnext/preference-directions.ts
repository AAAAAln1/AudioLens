/**
 * 偏好方向与离散网格：把每个可解释的听感方向映射为有限、可逆的参数坐标集合。
 *
 * 首批覆盖：底噪轻重、齿音软硬、空间宽度、冲击力、清晰/温暖/耐听。
 * 数值由 schema、技能保护、当前采样率与设备能力共同决定；提供约束时按交集生成，
 * 零自由度直接给唯一结果，不凑数。
 */
import type { MeasurementResult } from "../../measure/types";
import { PARAM_SCHEMA_MAP } from "../../params/schema/index";
import type { ParamState } from "../../params/types";
import { dialogueRoom, splitSibilance } from "../skills/dialogue";
import { edmImpact } from "../skills/music";
import { hashText, stableSerialize } from "./candidates";

/** 方向 ID。 */
export type StudioDirectionId = "noise" | "sibilance" | "space" | "transient" | "clarity" | "warmth" | "comfort";

/** 方向约束（来自技能保护、锁定项与当前链能力）。 */
export interface DirectionLimits {
  readonly max?: number;
  readonly min?: number;
  readonly step?: number;
  readonly lockedKeys?: readonly string[];
  readonly lockedBands?: readonly number[];
  readonly allowMid?: boolean;
  readonly allowHigh?: boolean;
  /** 技能固定搭配参数（随每个点一起提交）。 */
  readonly fixed?: Readonly<Record<string, unknown>>;
  /** 不可用原因（如模块不可用/单声道）。 */
  readonly unavailable?: string;
  /** 是否继承技能默认固定项（默认 true）。 */
  readonly useSkillDefaults?: boolean;
}

/** 网格点。 */
export interface PreferencePoint {
  readonly index: number;
  /** 方向强度标量（如降噪 dB、齿音深度 dB、宽度百分比、EQ 提升 dB）。 */
  readonly value: number;
  /** 归一化坐标 [0,1]，与 value 线性可逆。 */
  readonly u: number;
  /** 相对冻结基线的补丁。 */
  readonly patch: Readonly<Record<string, unknown>>;
}

/** 离散方向网格：最多 17 个覆盖端点与中间的均匀取样点。 */
export interface PreferenceGrid {
  readonly id: string;
  readonly directionId: StudioDirectionId | string;
  readonly semanticVersion: string;
  readonly label: string;
  readonly baseFingerprint: string;
  readonly step: number;
  readonly points: readonly PreferencePoint[];
}

/** 方向元信息。 */
export interface DirectionInfo {
  readonly id: StudioDirectionId;
  readonly label: string;
  readonly description: string;
}

export const STUDIO_DIRECTIONS: readonly DirectionInfo[] = [
  { id: "noise", label: "底噪轻重", description: "只改变降噪最大衰减量，保留尾音与辅音" },
  { id: "sibilance", label: "齿音软硬", description: "只改变齿音最大衰减深度，固定频率与阈值" },
  { id: "space", label: "空间宽度", description: "中高频宽度联动，低频与相位保护不动" },
  { id: "transient", label: "冲击力", description: "只改变瞬态起音，保护峰值与动态" },
  { id: "clarity", label: "清晰度", description: "清理低中频堆积并适度提升存在感" },
  { id: "warmth", label: "温暖度", description: "低中频补暖，略收高频硬度" },
  { id: "comfort", label: "耐听度", description: "收敛 4–9 kHz 硬度，保留细节" },
];

export const MAX_GRID_POINTS = 17;

function baseValues(params: ParamState): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(params)) values[key] = entry.value;
  return values;
}

function numberParam(params: ParamState, key: string, fallback: number): number {
  const value = params[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function boolParam(params: ParamState, key: string, fallback: boolean): boolean {
  const value = params[key]?.value;
  return typeof value === "boolean" ? value : fallback;
}

function arrayParam(params: ParamState, key: string): number[] | null {
  const value = params[key]?.value;
  return Array.isArray(value) && value.every((entry) => typeof entry === "number") ? [...(value as number[])] : null;
}

function schemaNumber(key: string, field: "min" | "max" | "step", fallback: number): number {
  const definition = PARAM_SCHEMA_MAP[key];
  const value = definition?.[field];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function roundStep(value: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return value;
  return Math.round(value / step) * step;
}

/**
 * 生成给定范围与步长的有限网格值并量化去重；超过 17 个时均匀取样覆盖端点与中间。
 *
 * @param min 下限
 * @param max 上限
 * @param step 步长
 * @returns 升序强度值
 */
export function gridValues(min: number, max: number, step: number): number[] {
  if (![min, max, step].every(Number.isFinite) || step <= 0 || max < min) return [];
  const raw: number[] = [];
  const count = Math.floor((max - min) / step + 1e-9) + 1;
  for (let index = 0; index < Math.min(count, 1000); index += 1) {
    const value = Number((min + index * step).toFixed(6));
    if (value > max + 1e-9) break;
    if (!raw.some((entry) => Math.abs(entry - value) < 1e-9)) raw.push(value);
  }
  if (raw.length === 0 && min <= max) raw.push(min);
  if (raw.length <= MAX_GRID_POINTS) return raw;
  const sampled: number[] = [];
  for (let index = 0; index < MAX_GRID_POINTS; index += 1) {
    const ratio = index / (MAX_GRID_POINTS - 1);
    // 量化到有效步长并去重，同时始终覆盖端点。
    const stepsFromMin = Math.round(((max - min) * ratio) / step);
    const rawValue = min + stepsFromMin * step;
    const value = Number(Math.max(min, Math.min(max, rawValue)).toFixed(6));
    if (!sampled.some((entry) => Math.abs(entry - value) < 1e-9)) sampled.push(value);
  }
  if (sampled[0] !== min) sampled.unshift(min);
  if (sampled[sampled.length - 1] !== max) sampled.push(max);
  while (sampled.length > MAX_GRID_POINTS) {
    // 移除靠近中间的非端点项，保证端点始终存在。
    sampled.splice(Math.floor(sampled.length / 2), 1);
  }
  return sampled;
}

function buildGrid(
  directionId: string,
  label: string,
  semanticVersion: string,
  base: ParamState,
  step: number,
  entries: readonly { value: number; patch: Readonly<Record<string, unknown>> }[],
): PreferenceGrid {
  const values = entries.map((entry) => entry.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const points: PreferencePoint[] = entries.map((entry, index) => ({
    index,
    value: entry.value,
    u: span > 0 ? (entry.value - min) / span : 0,
    patch: entry.patch,
  }));
  return {
    id: `${directionId}:${semanticVersion}:${hashText(stableSerialize(baseValues(base)))}`,
    directionId,
    semanticVersion,
    label,
    baseFingerprint: stableSerialize(baseValues(base)),
    step,
    points,
  };
}

function withFixed(fixed: Readonly<Record<string, unknown>> | undefined, patch: Readonly<Record<string, unknown>>) {
  return { ...(fixed ?? {}), ...patch };
}

function buildNoise(
  base: ParamState,
  measurement: MeasurementResult | null | undefined,
  limits: DirectionLimits,
): PreferenceGrid {
  const def = PARAM_SCHEMA_MAP["denoise.maxReductionDb"];
  const maxSchema = schemaNumber("denoise.maxReductionDb", "max", 18);
  let max = limits.max;
  const fixed: Record<string, unknown> = {};
  if (max === undefined) {
    if (measurement && limits.useSkillDefaults !== false) {
      try {
        const decision = dialogueRoom.decide({ text: "底噪降一点", measurement, params: base, intensity: "standard" });
        const patch = decision.patch;
        const value = patch["denoise.maxReductionDb"];
        if (typeof value === "number" && Number.isFinite(value)) max = Math.abs(value);
        for (const [key, entry] of Object.entries(patch)) {
          if (key !== "denoise.maxReductionDb" && key !== "denoise.enabled") fixed[key] = entry;
        }
      } catch {
        max = undefined;
      }
    }
    max = max ?? Math.min(8, maxSchema);
  }
  max = Math.max(0, Math.min(maxSchema, max));
  const min = Math.max(0, Math.min(max, limits.min ?? 0));
  const step = Math.max(0.5, limits.step ?? Math.max(1, def?.step ?? 1));
  const values = gridValues(min, max, step);
  const entries = values.map((value) => ({
    value,
    patch:
      value <= 0
        ? { "denoise.enabled": false, "denoise.maxReductionDb": 0 }
        : withFixed(fixed, { "denoise.enabled": true, "denoise.maxReductionDb": value }),
  }));
  return buildGrid("noise", "底噪轻重", "taste.v1", base, step, entries);
}

function buildSibilance(
  base: ParamState,
  measurement: MeasurementResult | null | undefined,
  limits: DirectionLimits,
): PreferenceGrid {
  const maxSchema = schemaNumber("deEsser.rangeDb", "max", 0);
  const minSchema = schemaNumber("deEsser.rangeDb", "min", -12);
  let cap = limits.max;
  const fixed: Record<string, unknown> = {};
  if (limits.useSkillDefaults !== false && measurement) {
    try {
      const decision = splitSibilance.decide({ text: "齿音", measurement, params: base, intensity: "standard" });
      const patch = decision.patch;
      const range = patch["deEsser.rangeDb"];
      if (cap === undefined && typeof range === "number" && Number.isFinite(range)) cap = Math.abs(range);
      for (const [key, entry] of Object.entries(patch)) {
        if (key === "deEsser.rangeDb" || key === "deEsser.enabled") continue;
        fixed[key] = entry;
      }
    } catch {
      cap = undefined;
    }
  }
  cap = cap ?? 6;
  // 允许深度不能超过 schema 负向下限。
  const maxDepth = Math.min(Math.abs(minSchema), Math.max(0, cap));
  const minDepth = Math.max(0, limits.min ?? 0);
  const step = limits.step ?? 0.5;
  const values = gridValues(minDepth, maxDepth, step);
  const entries = values.map((depth) => ({
    value: depth,
    patch:
      depth <= 0
        ? withFixed(fixed, { "deEsser.enabled": false, "deEsser.rangeDb": Math.min(0, maxSchema) })
        : withFixed(fixed, { "deEsser.enabled": true, "deEsser.rangeDb": -depth }),
  }));
  return buildGrid("sibilance", "齿音软硬", "taste.v1", base, step, entries);
}

function buildSpace(
  base: ParamState,
  measurement: MeasurementResult | null | undefined,
  limits: DirectionLimits,
): PreferenceGrid {
  const baseMid = numberParam(base, "stereo.midWidth", 100);
  const baseHigh = numberParam(base, "stereo.highWidth", 100);
  let allowMid = limits.allowMid ?? true;
  let allowHigh = limits.allowHigh ?? true;
  if (measurement && limits.useSkillDefaults !== false) {
    if (
      measurement.channels < 2 ||
      measurement.sideMidDb <= -60 ||
      measurement.correlation < 0.3 ||
      (measurement.stereoBand?.monoLossDb ?? 0) >= 3
    ) {
      allowMid = false;
      allowHigh = false;
    } else {
      const mid = measurement.stereoBand?.mid;
      const high = measurement.stereoBand?.high;
      if (!mid || mid.phaseRisk || mid.correlation < 0.3) allowMid = false;
      if (!high || high.phaseRisk || high.correlation < 0.3) allowHigh = false;
    }
  }
  const step = limits.step ?? 10;
  const schemaMin = schemaNumber("stereo.midWidth", "min", 0);
  const schemaMax = schemaNumber("stereo.midWidth", "max", 200);
  const min = Math.max(schemaMin, limits.min ?? 60);
  const max = Math.min(schemaMax, limits.max ?? 150);
  if (!allowMid && !allowHigh) {
    const value = Math.round((baseMid + baseHigh) / 2);
    return buildGrid("space", "空间宽度", "taste.v1", base, step, [{ value, patch: {} }]);
  }
  const values = gridValues(min, max, step);
  const entries = values.map((value) => {
    const patch: Record<string, unknown> = {};
    if (allowMid) patch["stereo.midWidth"] = value;
    if (allowHigh) patch["stereo.highWidth"] = value;
    const changed = (allowMid && value !== baseMid) || (allowHigh && value !== baseHigh);
    if (changed) patch["stereo.enabled"] = true;
    return { value, patch: changed ? patch : {} };
  });
  return buildGrid("space", "空间宽度", "taste.v1", base, step, entries);
}

function buildTransient(
  base: ParamState,
  measurement: MeasurementResult | null | undefined,
  limits: DirectionLimits,
): PreferenceGrid {
  const schemaMax = schemaNumber("transient.attackDb", "max", 6);
  let cap = limits.max;
  const fixed: Record<string, unknown> = {};
  if (cap === undefined) {
    if (measurement) {
      try {
        const decision = edmImpact.decide({ text: "底鼓", measurement, params: base, intensity: "standard" });
        const patch = decision.patch;
        const value = patch["transient.attackDb"];
        if (typeof value === "number" && Number.isFinite(value)) cap = Math.max(0, value);
        for (const key of ["transient.fastSamples", "transient.slowSamples"]) {
          if (typeof patch[key] === "number") fixed[key] = patch[key];
        }
      } catch {
        cap = undefined;
      }
    }
    cap = cap ?? 3;
  }
  cap = Math.max(0, Math.min(schemaMax, cap));
  const step = limits.step ?? 0.5;
  const values = gridValues(limits.min ?? 0, cap, step);
  const entries = values.map((value) => ({
    value,
    patch:
      value <= 0
        ? withFixed(fixed, { "transient.enabled": false, "transient.attackDb": 0 })
        : withFixed(fixed, { "transient.enabled": true, "transient.attackDb": value }),
  }));
  return buildGrid("transient", "冲击力", "taste.v1", base, step, entries);
}

const TONE_VECTORS: Record<
  "clarity" | "warmth" | "comfort",
  { label: string; description: string; vector: Record<number, number> }
> = {
  clarity: {
    label: "清晰度",
    description: "清理低中频堆积并适度提升存在感",
    vector: { 6: -0.5, 7: -0.75, 8: -0.5, 11: 0.75, 12: 1, 13: 0.75 },
  },
  warmth: {
    label: "温暖度",
    description: "低中频补暖，略收高频硬度",
    vector: { 6: 0.75, 7: 1, 8: 0.5, 14: -0.25, 15: -0.25 },
  },
  comfort: {
    label: "耐听度",
    description: "收敛 4–9 kHz 硬度，保留细节",
    vector: { 13: -0.35, 14: -1, 15: -0.75 },
  },
};

function buildTone(id: "clarity" | "warmth" | "comfort", base: ParamState, limits: DirectionLimits): PreferenceGrid {
  const info = TONE_VECTORS[id];
  const target = arrayParam(base, "eq.target");
  const maxBoost = arrayParam(base, "eq.maxBoost") ?? [];
  const maxCut = arrayParam(base, "eq.maxCut") ?? [];
  const onlyCut = boolParam(base, "eq.onlyCut", false);
  const lockedBands = new Set(limits.lockedBands ?? []);
  const step = limits.step ?? 0.5;
  const maxLevel = Math.max(0, Math.min(1.5, limits.max ?? 1.5));
  const levels = gridValues(limits.min ?? 0, maxLevel, step);
  const minRange = schemaNumber("eq.target", "min", -20);
  const maxRange = schemaNumber("eq.target", "max", 5);
  const entries = levels.map((level) => {
    if (level <= 0 || !target) return { value: level, patch: {} };
    const next = [...target];
    let changed = false;
    for (const [bandKey, coefficient] of Object.entries(info.vector)) {
      const band = Number(bandKey);
      if (lockedBands.has(band)) continue;
      const before = target[band];
      if (typeof before !== "number") continue;
      let desired = before + coefficient * level;
      const delta = desired - before;
      if (onlyCut && delta > 0) continue;
      if (delta > 0) {
        const allowedBoost = maxBoost[band] ?? 12;
        if (delta > allowedBoost) desired = before + allowedBoost;
      } else if (delta < 0) {
        const allowedCut = maxCut[band] ?? 12;
        if (-delta > allowedCut) desired = before - allowedCut;
      }
      desired = Math.max(minRange, Math.min(maxRange, desired));
      desired = roundStep(desired, step);
      if (Math.abs(desired - before) < 1e-9) continue;
      next[band] = desired;
      changed = true;
    }
    return { value: level, patch: changed ? { "eq.enabled": true, "eq.target": next } : {} };
  });
  return buildGrid(id, info.label, "taste.v1", base, step, entries);
}

/**
 * 构造指定方向的离散网格。
 *
 * @param directionId 方向
 * @param input 基线参数、测量与约束
 * @returns 网格（可能只有 1 个点表示零自由度）
 */
export function buildDirectionGrid(
  directionId: StudioDirectionId,
  input: {
    readonly base: ParamState;
    readonly measurement?: MeasurementResult | null;
    readonly limits?: DirectionLimits;
  },
): PreferenceGrid {
  const limits = input.limits ?? {};
  if (limits.unavailable) {
    return buildGrid(
      directionId,
      STUDIO_DIRECTIONS.find((item) => item.id === directionId)?.label ?? directionId,
      "taste.v1",
      input.base,
      1,
      [{ value: 0, patch: {} }],
    );
  }
  switch (directionId) {
    case "noise":
      return buildNoise(input.base, input.measurement, limits);
    case "sibilance":
      return buildSibilance(input.base, input.measurement, limits);
    case "space":
      return buildSpace(input.base, input.measurement, limits);
    case "transient":
      return buildTransient(input.base, input.measurement, limits);
    case "clarity":
    case "warmth":
    case "comfort":
      return buildTone(directionId, input.base, limits);
  }
}
