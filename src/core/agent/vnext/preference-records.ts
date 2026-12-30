/**
 * 长期偏好记录：唯一一张本机偏好表的数据形状、校验与人话摘要。
 *
 * - 只保存用户确认的方向/程度/范围与交互选项，不保存原话、模型回复、音频、路径或设备显示名。
 * - `kind=taste` 为听感方向；`kind=interaction` 为显示/盲听等界面偏好。
 */

/** 存储键（独立于 `audiolens.agent.v1` 与 Live `.confirmed`）。 */
export const PREFERENCE_STORAGE_KEY = "audiolens.preferences.v1";

/** 偏好种类。 */
export type PreferenceKind = "taste" | "interaction";

/** 适用范围。 */
export type PreferenceScope = "purpose" | "device" | "device-purpose" | "common";

/** 听感方向符号：more 表示沿该方向更强，less 更弱。 */
export type TasteDirection = "more" | "less";

/** 程度。 */
export type TasteStrength = "slight" | "moderate" | "clear";

/** 适用模式。 */
export type PreferenceMode = "studio" | "live";

/** 已保存的归一化分布（仅同方向、语义版本与尺度相容时可初始化先验）。 */
export interface PreferenceDistribution {
  readonly directionId: string;
  readonly semanticVersion: string;
  readonly step: number;
  readonly values: readonly number[];
  readonly comparisons: number;
}

/** 听感记录。 */
export interface TastePreferenceRecord {
  readonly id: string;
  readonly revision: number;
  readonly schemaVersion: 1;
  readonly kind: "taste";
  readonly scope: PreferenceScope;
  readonly source: "user_confirmed" | "explicit_statement";
  readonly mode: PreferenceMode;
  /** 用途（如 podcast / music / general）；空表示不限。 */
  readonly purpose: string | null;
  /** 本机隔离设备键（不透明字符串，不含显示名）；空表示不限或非设备范围。 */
  readonly deviceKey: string | null;
  /** 听感方向（如 comfort / voice_position / high_tone / noise / sibilance / space / transient / clarity / warmth）。 */
  readonly dimension: string;
  readonly direction: TasteDirection;
  readonly strength: TasteStrength;
  /** 有效比较数（未试听直接说“以后人声近一点”时为 0）。 */
  readonly comparisons: number;
  readonly distribution: PreferenceDistribution | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 交互偏好记录。 */
export interface InteractionPreferenceRecord {
  readonly id: string;
  readonly revision: number;
  readonly schemaVersion: 1;
  readonly kind: "interaction";
  readonly scope: "common";
  readonly source: "user_confirmed";
  readonly option: "detail" | "blindLabels";
  readonly value: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 偏好记录。 */
export type PreferenceRecord = TastePreferenceRecord | InteractionPreferenceRecord;

/** 摘要标签表。 */
const DIMENSION_LABELS: Record<string, string> = {
  noise: "底噪",
  sibilance: "齿音",
  space: "空间宽度",
  transient: "冲击力",
  clarity: "清晰度",
  warmth: "温暖度",
  comfort: "耐听度",
  voice_position: "人声位置",
  high_tone: "高频",
  bass_weight: "低音",
  width: "空间宽度",
  speech: "人声",
  bass: "低音",
  treble: "高频",
};

const STRENGTH_LABELS: Record<TasteStrength, string> = {
  slight: "稍微",
  moderate: "适度",
  clear: "明显",
};

/**
 * 生成面向用户的人话摘要（完全由允许字段推导）。
 *
 * @param record 听感记录
 * @returns 摘要
 */
export function summarizeTaste(record: Pick<TastePreferenceRecord, "dimension" | "direction" | "strength">): string {
  if (!Object.prototype.hasOwnProperty.call(DIMENSION_LABELS, record.dimension)) return "请选择听感方向";
  const label = DIMENSION_LABELS[record.dimension];
  const strength = record.strength === "slight" ? "稍" : record.strength === "clear" ? "明显更" : "";
  const positive = record.direction === "more";
  switch (record.dimension) {
    case "speech":
    case "voice_position":
      return positive ? `人声${strength || "稍"}近一点` : `人声${strength || "稍"}远一点`;
    case "high_tone":
    case "treble":
      return positive ? `高频${strength}亮一点` : `高频${record.strength === "slight" ? "柔" : "更柔"}一点`;
    case "bass_weight":
    case "bass":
      return positive ? `低音${strength || "稍"}足一点` : `低音${strength || "稍"}收一点`;
    case "comfort":
      return positive ? `声音${strength || "更"}耐听` : `${label}${strength || "适当"}减少`;
    case "clarity":
      return positive ? `声音${strength || "更"}清晰` : `${label}${strength || "适当"}减少`;
    case "warmth":
      return positive ? `声音${strength || "更"}温暖` : `${label}${strength || "适当"}减少`;
    case "sibilance":
      return positive ? `齿音${strength || "更"}柔和` : `齿音${strength || "稍"}多一点`;
    case "noise":
      return positive ? `底噪${strength || "更"}轻` : `底噪${strength || "稍"}保留多一点`;
    case "space":
    case "width":
      return positive ? `空间感${strength || "稍"}宽一点` : `空间感${strength || "稍"}收一点`;
    case "transient":
      return positive ? `冲击力${strength || "稍"}强一点` : `冲击力${strength || "稍"}柔一点`;
    default:
      return `${label} · ${positive ? "更强" : "更弱"}（${STRENGTH_LABELS[record.strength]}）`;
  }
}

/**
 * 范围说明。
 *
 * @param record 记录
 * @returns 范围人话
 */
export function describePreferenceScope(record: PreferenceRecord): string {
  if (record.kind === "interaction") return "本机通用界面偏好";
  if (record.scope === "common") return "本机通用（Studio 和 Live 以后都会参考）";
  if (record.scope === "device-purpose") return "仅当前设备与用途";
  if (record.scope === "device") return "仅当前设备";
  return record.purpose ? `仅当前模式与用途（${record.purpose}）` : "仅当前模式与用途";
}

/**
 * 交互选项合法值。
 *
 * @param option 选项
 * @returns 允许值
 */
export function interactionValues(option: InteractionPreferenceRecord["option"]): readonly string[] {
  return option === "detail" ? ["concise", "standard", "technical"] : ["on", "off"];
}

/**
 * 校验一条记录的字段、范围与规模（加载与写入共用）。
 *
 * @param value 原始值
 * @returns 是否合法
 */
export function isValidPreferenceRecord(value: unknown): value is PreferenceRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as PreferenceRecord;
  if (
    typeof r.id !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(r.id) ||
    r.schemaVersion !== 1 ||
    !Number.isSafeInteger(r.revision) ||
    r.revision < 1
  )
    return false;
  for (const stamp of [r.createdAt, r.updatedAt]) {
    if (
      typeof stamp !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(stamp) ||
      !Number.isFinite(Date.parse(stamp)) ||
      new Date(stamp).toISOString() !== stamp
    )
      return false;
  }
  if (r.kind === "interaction")
    return (
      Object.keys(r).length === 10 &&
      r.scope === "common" &&
      r.source === "user_confirmed" &&
      ["detail", "blindLabels"].includes(r.option) &&
      interactionValues(r.option).includes(r.value)
    );
  if (
    r.kind !== "taste" ||
    Object.keys(r).length !== 16 ||
    !["studio", "live"].includes(r.mode) ||
    !["user_confirmed", "explicit_statement"].includes(r.source)
  )
    return false;
  if (
    !["common", "device", "purpose", "device-purpose"].includes(r.scope) ||
    !["more", "less"].includes(r.direction) ||
    !["slight", "moderate", "clear"].includes(r.strength)
  )
    return false;
  if (typeof r.dimension !== "string" || !Object.prototype.hasOwnProperty.call(DIMENSION_LABELS, r.dimension))
    return false;
  if ((r.scope === "common" || r.mode === "live") && ["noise", "transient", "warmth"].includes(r.dimension))
    return false;
  const device = r.scope === "device" || r.scope === "device-purpose";
  const purpose = r.scope === "purpose" || r.scope === "device-purpose";
  if (
    device
      ? r.mode !== "live" || typeof r.deviceKey !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(r.deviceKey)
      : r.deviceKey !== null
  )
    return false;
  if (
    purpose
      ? !r.purpose ||
        ![
          "general",
          "podcast",
          "music",
          "speech",
          "voice",
          "video",
          "movie",
          "game",
          "meeting",
          "stream",
          "vocal",
          "dialogue",
        ].includes(r.purpose)
      : r.purpose !== null
  )
    return false;
  if (
    !Number.isSafeInteger(r.comparisons) ||
    r.comparisons < 0 ||
    r.comparisons > 10000 ||
    (r.source === "explicit_statement" && r.comparisons !== 0)
  )
    return false;
  const d = r.distribution;
  if (d === null) return true;
  if (
    !d ||
    typeof d !== "object" ||
    Object.keys(d).length !== 5 ||
    r.scope !== "purpose" ||
    r.mode !== "studio" ||
    r.comparisons === 0
  )
    return false;
  if (
    d.directionId !== r.dimension ||
    d.semanticVersion !== "taste.v1" ||
    d.comparisons !== r.comparisons ||
    !Number.isFinite(d.step) ||
    d.step <= 0 ||
    d.step > 100
  )
    return false;
  if (!Array.isArray(d.values) || d.values.length < 2 || d.values.length > 17) return false;
  let sum = 0;
  for (const weight of d.values) {
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) return false;
    sum += weight;
  }
  return Math.abs(sum - 1) < 1e-8;
}

/**
 * 记录唯一键：同范围同方向最多一条有效记录。
 *
 * @param record 记录或待写入字段
 * @returns 唯一键
 */
export function preferenceRecordKey(
  input:
    | Pick<InteractionPreferenceRecord, "kind" | "option">
    | {
        readonly kind: "taste";
        readonly scope: PreferenceScope;
        readonly mode: PreferenceMode;
        readonly purpose: string | null;
        readonly deviceKey: string | null;
        readonly dimension: string;
      },
): string {
  if (input.kind === "interaction") return `interaction|${input.option}`;
  const aliases: Record<string, string> = {
    speech: "voice_position",
    treble: "high_tone",
    bass: "bass_weight",
    width: "space",
  };
  return [
    "taste",
    input.scope,
    input.scope === "common" ? "" : input.mode,
    input.purpose ?? "",
    input.deviceKey ?? "",
    aliases[input.dimension] ?? input.dimension,
  ].join("|");
}
