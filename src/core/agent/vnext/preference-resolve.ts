/**
 * 读取偏好：纯函数 `resolvePreferences(scope, task, records)`。
 *
 * 先核对硬限制（模式/设备/用途/本轮禁止项），再按每个听感方向独立匹配：
 * 同时匹配设备与用途 > 同设备 > 同模式同用途 > 本机通用 > 中性。
 * 同一方向只命中一条，不累加；冲突只去掉对应方向，不整表覆盖。
 */
import {
  summarizeTaste,
  type PreferenceRecord,
  type PreferenceScope,
  type TasteDirection,
  type TastePreferenceRecord,
  type TasteStrength,
} from "./preference-records";

/** 任务上下文。 */
export interface PreferenceTask {
  readonly mode: "studio" | "live";
  readonly purpose?: string | null;
  readonly deviceKey?: string | null;
  /** 本轮涉及的方向（原名称即可，如 comfort / voice_position / speech）。 */
  readonly directions?: readonly string[];
  /** 本轮明确禁止/相反的要求（如“别动低音”“别把人声拉近”）。 */
  readonly blockedDirections?: readonly string[];
  /** 本次完全照原声/忽略全部偏好。 */
  readonly ignoreAll?: boolean;
  /** 本次不用已保存偏好（中性起点）。 */
  readonly disableForTask?: boolean;
}

/** 解析后的单条提示。 */
export interface ResolvedHint {
  /** 原始维度。 */
  readonly sourceDimension: string;
  /** 适配当前模式后的维度。 */
  readonly direction: string;
  readonly sign: TasteDirection;
  readonly strength: TasteStrength;
  readonly recordId: string;
  readonly revision: number;
  readonly scope: PreferenceScope;
  readonly summary: string;
  /** 跨模式适配说明。 */
  readonly crossMode: boolean;
}

/** 被忽略的记录与原因。 */
export interface IgnoredPreference {
  readonly recordId: string;
  readonly summary: string;
  readonly reason:
    | "ignored_for_this_task"
    | "user_disabled"
    | "mode_mismatch"
    | "device_mismatch"
    | "purpose_mismatch"
    | "studio_ignores_device"
    | "incompatible_dimension"
    | "explicit_conflict"
    | "not_requested"
    | "less_specific"
    | "superseded";
}

/** 解析结果。 */
export interface ResolvedPreferences {
  readonly hints: readonly ResolvedHint[];
  readonly ignored: readonly IgnoredPreference[];
  /** 供“参考了哪些偏好”展开。 */
  readonly consulted: readonly ResolvedHint[];
  readonly interactions: {
    readonly detail: "concise" | "standard" | "technical" | null;
    readonly blindLabels: "on" | "off" | null;
  };
  /** 实际使用的记录修订号。 */
  readonly revisions: Readonly<Record<string, number>>;
}

/** 跨模式兼容映射：返回目标模式下的语义方向。 */
export function mapDimensionForMode(
  dimension: string,
  direction: TasteDirection,
  target: "studio" | "live",
): { direction: string; sign: TasteDirection } | null {
  const flip = (sign: TasteDirection): TasteDirection => (sign === "more" ? "less" : "more");
  if (target === "live") {
    switch (dimension) {
      case "voice_position":
      case "speech":
        return { direction: "speech", sign: direction };
      case "high_tone":
      case "treble":
        return { direction: "treble", sign: direction };
      case "bass_weight":
      case "bass":
        return { direction: "bass", sign: direction };
      case "space":
      case "width":
        return { direction: "width", sign: direction };
      case "comfort":
        return { direction: "treble", sign: flip(direction) };
      case "sibilance":
        return { direction: "treble", sign: direction === "more" ? "less" : "more" };
      case "clarity":
        return { direction: "speech", sign: direction };
      default:
        return null;
    }
  }
  switch (dimension) {
    case "voice_position":
    case "speech":
      return { direction: "voice_position", sign: direction };
    case "high_tone":
    case "treble":
      return { direction: "high_tone", sign: direction };
    case "bass_weight":
    case "bass":
      return { direction: "bass_weight", sign: direction };
    case "space":
    case "width":
      return { direction: "space", sign: direction };
    case "comfort":
    case "clarity":
    case "warmth":
    case "sibilance":
    case "noise":
    case "transient":
      return { direction: dimension, sign: direction };
    default:
      return null;
  }
}

const SCOPE_RANK: Record<PreferenceScope, number> = {
  "device-purpose": 4,
  device: 3,
  purpose: 2,
  common: 1,
};

/**
 * 解析当前任务可参考的偏好。
 *
 * @param task 任务上下文
 * @param records 本机长期偏好记录
 * @returns 解析结果
 */
export function resolvePreferences(task: PreferenceTask, records: readonly PreferenceRecord[]): ResolvedPreferences {
  const hints: ResolvedHint[] = [];
  const ignored: IgnoredPreference[] = [];
  const interactions: {
    detail: ResolvedPreferences["interactions"]["detail"];
    blindLabels: ResolvedPreferences["interactions"]["blindLabels"];
  } = {
    detail: null,
    blindLabels: null,
  };
  const taste = records.filter((entry): entry is TastePreferenceRecord => entry.kind === "taste");
  for (const record of records) {
    if (record.kind !== "interaction") continue;
    if (record.option === "detail") interactions.detail = record.value as "concise" | "standard" | "technical";
    if (record.option === "blindLabels") interactions.blindLabels = record.value as "on" | "off";
  }
  if (task.ignoreAll) {
    for (const record of taste) {
      ignored.push({ recordId: record.id, summary: summarizeTaste(record), reason: "ignored_for_this_task" });
    }
    return { hints, ignored, consulted: [], interactions, revisions: {} };
  }
  if (task.disableForTask) {
    for (const record of taste) {
      ignored.push({ recordId: record.id, summary: summarizeTaste(record), reason: "user_disabled" });
    }
    return { hints, ignored, consulted: [], interactions, revisions: {} };
  }
  const axes = (names: readonly string[]) =>
    new Set(names.flatMap((name) => [name, mapDimensionForMode(name, "more", task.mode)?.direction ?? name]));
  const blocked = axes(task.blockedDirections ?? []);
  const requested = task.directions ? axes(task.directions) : null;
  const byDirection = new Map<string, { hint: ResolvedHint; rank: number; updatedAt: string }>();
  for (const record of taste) {
    const summary = summarizeTaste(record);
    // 1. 设备隔离：Studio 绝不读取 Live 设备补偿。
    if (
      task.mode === "studio" &&
      (record.scope === "device" || record.scope === "device-purpose" || record.deviceKey !== null)
    ) {
      ignored.push({ recordId: record.id, summary, reason: "studio_ignores_device" });
      continue;
    }
    // 2. 模式与跨模式适配：目标模式下的语义维度名称必须统一。
    if (record.mode !== task.mode && record.scope !== "common") {
      ignored.push({ recordId: record.id, summary, reason: "mode_mismatch" });
      continue;
    }
    const crossMode = record.mode !== task.mode;
    const mapped = mapDimensionForMode(record.dimension, record.direction, task.mode);
    if (!mapped || (record.scope === "common" && !mapDimensionForMode(record.dimension, record.direction, "live"))) {
      ignored.push({ recordId: record.id, summary, reason: "incompatible_dimension" });
      continue;
    }
    // 3. 设备与用途范围。
    const needsDevice = record.scope === "device" || record.scope === "device-purpose";
    const needsPurpose = record.scope === "purpose" || record.scope === "device-purpose";
    if (needsDevice && (!task.deviceKey || !record.deviceKey || record.deviceKey !== task.deviceKey)) {
      ignored.push({ recordId: record.id, summary, reason: "device_mismatch" });
      continue;
    }
    if (needsPurpose && (!task.purpose || record.purpose !== task.purpose)) {
      ignored.push({ recordId: record.id, summary, reason: "purpose_mismatch" });
      continue;
    }
    // 4. 本轮明确要求与禁止项。
    if (blocked.has(record.dimension) || blocked.has(mapped.direction)) {
      ignored.push({ recordId: record.id, summary, reason: "explicit_conflict" });
      continue;
    }
    if (requested && !requested.has(record.dimension) && !requested.has(mapped.direction)) {
      ignored.push({ recordId: record.id, summary, reason: "not_requested" });
      continue;
    }
    const hint: ResolvedHint = {
      sourceDimension: record.dimension,
      direction: mapped.direction,
      sign: mapped.sign,
      strength: record.strength,
      recordId: record.id,
      revision: record.revision,
      scope: record.scope,
      summary,
      crossMode,
    };
    const rank = SCOPE_RANK[record.scope];
    const current = byDirection.get(mapped.direction);
    if (!current) {
      byDirection.set(mapped.direction, { hint, rank, updatedAt: record.updatedAt });
    } else if (rank > current.rank || (rank === current.rank && record.updatedAt > current.updatedAt)) {
      ignored.push({ recordId: current.hint.recordId, summary: current.hint.summary, reason: "less_specific" });
      byDirection.set(mapped.direction, { hint, rank, updatedAt: record.updatedAt });
    } else {
      ignored.push({ recordId: record.id, summary, reason: "less_specific" });
    }
  }
  for (const entry of byDirection.values()) hints.push(entry.hint);
  hints.sort((a, b) => a.direction.localeCompare(b.direction));
  const revisions: Record<string, number> = {};
  for (const hint of hints) revisions[hint.recordId] = hint.revision;
  return { hints, ignored, consulted: hints, interactions, revisions };
}

/**
 * 程度到建议强度比例（不是概率，也不等于效果开度）。
 *
 * @param strength 程度
 * @returns 目标归一化强度
 */
export function strengthToRatio(strength: TasteStrength): number {
  return strength === "slight" ? 0.3 : strength === "clear" ? 0.75 : 0.5;
}

/**
 * 本次使用的最小可发送摘要（Studio 外发记忆需单独批准的最小文字，不含范围/表/历史）。
 *
 * @param hints 命中的偏好
 * @returns 摘要文本
 */
export function minimalPreferenceSummary(hints: readonly ResolvedHint[]): string {
  return hints.map((hint) => hint.summary).join("；");
}
