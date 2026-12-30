/**
 * vNext Studio 视图模型与纯映射：轮次、候选、记忆卡、工具中文说明与显示偏好。
 */
import type { CandidateSummary, EffectiveChange } from "../../core/agent/vnext/candidates";
import { protectionGainDb, type LoudnessReading } from "../../core/agent/vnext/loudness";
import type { TasteDirection, TasteStrength } from "../../core/agent/vnext/preference-records";
import type { ResolvedHint, ResolvedPreferences } from "../../core/agent/vnext/preference-resolve";
import type { StudioRoundInfo } from "./studio-tools";

/** 候选视图。 */
export interface StudioCandidateView {
  /** 本地候选引用（cN）。 */
  readonly id: string;
  /** 展示编号（1 起；与展示顺序一致）。 */
  readonly slot: number;
  readonly status: CandidateSummary["status"];
  readonly summary: CandidateSummary;
  readonly failureCode?: string;
  readonly failureMessage?: string;
  readonly paramsFingerprint: string;
  readonly blindLabel: string;
  /** 变了什么（中文简述）。 */
  readonly changeLabel: string;
}

/** 轮次视图（当前或历史）。 */
export interface StudioRoundView {
  readonly roundId: string;
  readonly messageId: string;
  readonly roundNumber: number;
  readonly clipId: string;
  readonly clipStart: number;
  readonly clipEnd: number;
  readonly sampleRate: number;
  readonly clipSeconds: number;
  readonly rangeLabel: string;
  readonly comparison: boolean;
  readonly notes: readonly string[];
  readonly directionId: string | null;
  readonly directionLabel: string | null;
  readonly candidates: readonly StudioCandidateView[];
  readonly orderedIds: readonly string[];
  readonly equalLoudnessGroup: boolean;
  readonly equalLoudnessReason: string | null;
  readonly originalGainDb: number;
  /** 关闭相对匹配（听实际音量）时整组共用的保护衰减 dB。 */
  readonly actualGainDb: number;
  readonly selectedId: string | null;
  readonly voteId: string | null;
  readonly rejected: boolean;
  readonly inaudible: boolean;
  readonly active: boolean;
  readonly canCommit: boolean;
  readonly commitState: "idle" | "committing" | "committed" | "failed";
  readonly transactionId: string | null;
  readonly singleVersionReason: string | null;
  readonly preferenceUsed: readonly string[];
  readonly appliedToWhole: boolean;
  readonly stale: boolean;
  readonly totalTook: number;
}

/** 记忆卡草稿。 */
export interface MemoryDraft {
  readonly scope: "purpose" | "device" | "device-purpose" | "common";
  readonly mode: "studio" | "live";
  readonly purpose: string | null;
  readonly deviceKey: string | null;
  readonly dimension: string;
  readonly direction: TasteDirection;
  readonly strength: TasteStrength;
}

/** 记忆确认卡视图。 */
export interface MemoryCardView {
  readonly draft: MemoryDraft;
  readonly summary: string;
  readonly scopeText: string;
  readonly sourceText: string;
  readonly localOnly: true;
  readonly existingSummary: string | null;
  readonly existingRevision: number | null;
  readonly conflictNote: string | null;
  readonly canConfirm: boolean;
  readonly confirmDisabledReason: string | null;
}

/** 偏好参考提示。 */
export interface PreferenceNotice {
  readonly hints: readonly ResolvedHint[];
  readonly ignored: ResolvedPreferences["ignored"];
  readonly summary: string;
  readonly disabledForTask: boolean;
  /** 是否已获准把最小摘要发给模型。 */
  readonly approvedForSend: boolean;
  readonly approvedSummary: string | null;
}

export function previewProgress({ variant, completedStages, totalStages, label }: Readonly<Record<string, unknown>>) {
  if (
    typeof variant === "number" &&
    typeof completedStages === "number" &&
    typeof totalStages === "number" &&
    totalStages > 0
  ) {
    return `正在准备试听 · 方案 ${variant} · 已完成 ${completedStages}/${totalStages} 步`;
  }
  return typeof label === "string" ? label : "正在准备试听";
}

/** 工具中文名。 */
export const TOOL_LABELS: Readonly<Record<string, string>> = {
  inspect_file: "读取文件信息",
  diagnose_audio: "读取诊断",
  measure_audio: "读取测量",
  get_param_schema: "查询参数定义",
  explain_parameter: "解释参数",
  propose_params: "参考本机技能建议",
  render_preview: "渲染片段试听",
  compare_metrics: "比较指标",
  evaluate_result: "核对结果",
  evaluate_goal: "核对目标",
  rollback_params: "申请撤销全曲修改",
  export_audio: "申请导出",
  propose_live: "准备实时试调",
  llm_request: "请求模型",
  apply_params: "应用参数",
};

/** 方向中文名。 */
export const DIRECTION_LABELS: Readonly<Record<string, string>> = {
  noise: "底噪轻重",
  sibilance: "齿音软硬",
  space: "空间宽度",
  transient: "冲击力",
  clarity: "清晰度",
  warmth: "温暖度",
  comfort: "耐听度",
  noise_cap: "保留尾音",
};

/** 工具中文标签。 */
export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? tool;
}

/** 方向中文标签。 */
export function directionLabel(directionId: string | null, fallback = "调音"): string {
  if (!directionId) return fallback;
  return DIRECTION_LABELS[directionId] ?? directionId;
}

/** 参数键中文简述。 */
function paramShort(key: string): string {
  const labels: Record<string, string> = {
    "denoise.maxReductionDb": "降噪深度",
    "denoise.enabled": "降噪开关",
    "deEsser.rangeDb": "齿音衰减",
    "deEsser.enabled": "齿音控制",
    "transient.attackDb": "瞬态起音",
    "transient.enabled": "瞬态整形",
    "stereo.midWidth": "中频宽度",
    "stereo.highWidth": "高频宽度",
    "stereo.enabled": "立体声处理",
    "eq.target": "目标曲线",
    "eq.enabled": "均衡",
    "loudness.targetLufs": "目标响度",
    "loudness.preserveInput": "保持输入响度",
  };
  return labels[key] ?? key;
}

/**
 * 把有效变更转成简短中文（盲听时 UI 可先隐藏）。
 *
 * @param changes 变更
 * @returns 文案
 */
export function changeLabelOf(changes: readonly EffectiveChange[]): string {
  if (changes.length === 0) return "无改动";
  const parts: string[] = [];
  for (const change of changes.slice(0, 3)) {
    const before = change.before;
    const after = change.after;
    if (Array.isArray(before) && Array.isArray(after)) {
      let maxDelta = 0;
      for (let index = 0; index < Math.max(before.length, after.length); index += 1) {
        const delta = Number(after[index] ?? 0) - Number(before[index] ?? 0);
        if (Math.abs(delta) > Math.abs(maxDelta)) maxDelta = delta;
      }
      parts.push(`${paramShort(change.key)} ${maxDelta >= 0 ? "+" : ""}${maxDelta.toFixed(1)} dB`);
      continue;
    }
    if (typeof after === "number" && typeof before === "number") {
      parts.push(`${paramShort(change.key)} ${before} → ${after}`);
    } else if (typeof after === "boolean") {
      parts.push(`${paramShort(change.key)} ${after ? "开" : "关"}`);
    } else {
      parts.push(paramShort(change.key));
    }
  }
  if (changes.length > 3) parts.push(`等 ${changes.length} 项`);
  return parts.join("，");
}

/**
 * 根据有效变更推断单一可解释方向（用于模型自由提案的同轴学习与继续）。
 *
 * @param changes 有效变更
 * @returns 方向或 null
 */
export function inferDirectionFromChanges(changes: readonly EffectiveChange[]): string | null {
  const keys = changes.map((change) => change.key);
  if (keys.length === 0) return null;
  const groups: { id: string; match: (key: string) => boolean }[] = [
    { id: "noise", match: (key) => key.startsWith("denoise.") },
    { id: "sibilance", match: (key) => key.startsWith("deEsser.") || key.startsWith("filter.deEss") },
    { id: "space", match: (key) => key.startsWith("stereo.") },
    { id: "transient", match: (key) => key.startsWith("transient.") },
  ];
  for (const group of groups) {
    if (keys.every(group.match)) return group.id;
  }
  return null;
}

export interface RoundViewInput {
  readonly info: StudioRoundInfo;
  readonly messageId: string;
  readonly roundNumber: number;
  readonly orderedIds: readonly string[];
  readonly directionId: string | null;
  readonly directionLabel: string | null;
  readonly singleVersionReason?: string | null;
  readonly preferenceUsed: readonly string[];
  readonly totalTook?: number;
}

/**
 * 由工具宿主轮次信息构建视图（叶片状态后续由控制器更新）。
 *
 * @param input 输入
 * @returns 视图
 */
export function buildRoundView(input: RoundViewInput): StudioRoundView {
  const { info } = input;
  const ordered = input.orderedIds.filter((id) => info.candidates.some((candidate) => candidate.summary.id === id));
  for (const candidate of info.candidates) {
    if (!ordered.includes(candidate.summary.id)) ordered.push(candidate.summary.id);
  }
  const readyCount = info.candidates.filter((candidate) => candidate.summary.status === "ready").length;
  const slots = new Map<string, number>();
  ordered.forEach((id, index) => slots.set(id, index + 1));
  const candidates: StudioCandidateView[] = info.candidates.map((candidate) => {
    const summary = candidate.summary;
    const slot = slots.get(summary.id) ?? 1;
    return {
      id: summary.id,
      slot,
      status: summary.status,
      summary,
      ...(summary.failureCode ? { failureCode: summary.failureCode } : {}),
      ...(summary.failureMessage ? { failureMessage: summary.failureMessage } : {}),
      paramsFingerprint: summary.paramsFingerprint,
      blindLabel: `方案 ${slot}`,
      changeLabel: changeLabelOf(summary.effectiveChanges),
    };
  });
  const clip = info.clip.clip;
  const readings: Record<string, LoudnessReading> = {
    original: { lufs: info.clip.dryMetrics.lufs, truePeakDbtp: info.clip.dryMetrics.truePeakDbtp },
  };
  for (const candidate of info.candidates) {
    const variant = candidate.summary.remeasure?.variant;
    if (candidate.summary.status === "ready" && variant) {
      readings[candidate.summary.id] = { lufs: variant.lufs, truePeakDbtp: variant.truePeakDbtp };
    }
  }
  const actualGainDb = protectionGainDb(readings);
  return {
    roundId: info.roundId,
    messageId: input.messageId,
    roundNumber: input.roundNumber,
    clipId: clip.clipId,
    clipStart: clip.start,
    clipEnd: clip.end,
    sampleRate: clip.sampleRate,
    clipSeconds: (clip.end - clip.start) / clip.sampleRate,
    rangeLabel: `${(clip.start / clip.sampleRate).toFixed(1)}–${(clip.end / clip.sampleRate).toFixed(1)} 秒`,
    comparison: info.clip.comparison,
    notes: info.clip.notes,
    directionId: input.directionId,
    directionLabel: input.directionLabel,
    candidates,
    orderedIds: ordered,
    equalLoudnessGroup: info.equalLoudnessGroup,
    equalLoudnessReason: info.equalLoudnessReason,
    originalGainDb: info.originalGainDb,
    actualGainDb,
    selectedId: null,
    voteId: null,
    rejected: false,
    inaudible: false,
    active: true,
    canCommit: readyCount > 0,
    commitState: "idle",
    transactionId: null,
    singleVersionReason: input.singleVersionReason ?? null,
    preferenceUsed: input.preferenceUsed,
    appliedToWhole: false,
    stale: false,
    totalTook: input.totalTook ?? 0,
  };
}

/** 记忆方向候选。 */
export const MEMORY_DIMENSIONS: readonly { readonly id: string; readonly label: string }[] = [
  { id: "voice_position", label: "人声位置" },
  { id: "high_tone", label: "高频" },
  { id: "bass_weight", label: "低音" },
  { id: "comfort", label: "耐听度" },
  { id: "clarity", label: "清晰度" },
  { id: "warmth", label: "温暖度" },
  { id: "sibilance", label: "齿音" },
  { id: "noise", label: "底噪" },
  { id: "space", label: "空间宽度" },
  { id: "transient", label: "冲击力" },
  { id: "speech", label: "人声（实时）" },
  { id: "treble", label: "高频（实时）" },
  { id: "bass", label: "低音（实时）" },
];

/**
 * 从原话推断要记住的方向与程度（只用于打开确认卡，不直接写入）。
 *
 * @param text 原话
 * @returns 草稿片段
 */
export function inferMemoryDraft(
  text: string,
  fallbackDirectionId: string | null,
): { readonly dimension: string; readonly direction: TasteDirection; readonly strength: TasteStrength } {
  const strength: TasteStrength = /明显|很多|大幅/.test(text)
    ? "clear"
    : /稍微|一点|稍/.test(text)
      ? "slight"
      : "moderate";
  const positive = !/别|不要|远|低|少|收/.test(text.replace(/以后|下次|偏好|喜欢|记住/g, ""));
  if (/人声/.test(text))
    return { dimension: "voice_position", direction: /远|靠后|往后|后移|退/.test(text) ? "less" : "more", strength };
  if (/高频|高音|柔/.test(text))
    return { dimension: "high_tone", direction: /柔|暗|少/.test(text) ? "less" : "more", strength };
  if (/低音|低频/.test(text))
    return { dimension: "bass_weight", direction: /少|收|轻/.test(text) ? "less" : "more", strength };
  if (/耐听/.test(text)) return { dimension: "comfort", direction: "more", strength };
  if (/清晰|清楚|通透/.test(text)) return { dimension: "clarity", direction: "more", strength };
  if (/温暖|暖|厚/.test(text)) return { dimension: "warmth", direction: "more", strength };
  if (/齿音/.test(text)) return { dimension: "sibilance", direction: "more", strength };
  if (/底噪|降噪/.test(text)) return { dimension: "noise", direction: "more", strength };
  if (/空间|声场|宽/.test(text)) return { dimension: "space", direction: positive ? "more" : "less", strength };
  if (/冲击|瞬态|起音/.test(text)) return { dimension: "transient", direction: "more", strength };
  if (fallbackDirectionId) {
    const map: Record<string, string> = {
      noise: "noise",
      sibilance: "sibilance",
      space: "space",
      transient: "transient",
      clarity: "clarity",
      warmth: "warmth",
      comfort: "comfort",
    };
    const dimension = map[fallbackDirectionId] ?? fallbackDirectionId;
    return { dimension, direction: "more", strength };
  }
  return { dimension: "voice_position", direction: "more", strength };
}

/**
 * 详情偏好下的补充说明（不改变候选、参数与权限）。
 *
 * @param detail 详细程度
 * @param changeLabel 变更摘要
 * @returns 文本
 */
export function detailSuffix(detail: "concise" | "standard" | "technical", changeLabel: string): string {
  if (detail === "concise") return "";
  if (detail === "technical") return `（参数变化：${changeLabel}）`;
  return "";
}
