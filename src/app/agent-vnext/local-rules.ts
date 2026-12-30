/**
 * Studio 本地规则：只处理无歧义的控件动作、作用范围与明确禁止项。
 *
 * - 离线调音计划：识别听感方向 → 本机网格 → 两版或单版试听（真实 DSP 由同一边界渲染）。
 * - 明确锁与精确值：提取为宿主校验的 LockSet，在线/离线一律执行。
 * - 自由文本评价（含否定/保留条件）不会被关键词自动当成投票。
 */
import type { LockSet, LockSpec } from "../../core/agent/vnext/locks";
import {
  buildDirectionGrid,
  type DirectionLimits,
  type PreferenceGrid,
  type StudioDirectionId,
} from "../../core/agent/vnext/preference-directions";
import {
  explicitChallenger,
  firstRoundPair,
  selectNextChallenger,
  type PreferenceState,
} from "../../core/agent/vnext/preferences";
import type { MeasurementResult } from "../../core/measure/types";
import { PARAM_SCHEMA_MAP } from "../../core/params/schema/index";
import type { ParamState } from "../../core/params/types";
import { validateValue } from "../../core/params/validate";
import type { ProcessChain } from "../../core/process/chain-profile";

/** 本轮显式约束。 */
export interface TurnConstraints {
  readonly locks: LockSet;
  /** 保留尾音/水声/吞字保护（限制降噪深度）。 */
  readonly protectTail: boolean;
  /** 明确禁止的偏好方向。 */
  readonly blockedDirections: readonly string[];
  /** 是否“不要处理/只解释”。 */
  readonly readOnly: boolean;
  /** 是否本次忽略已保存偏好。 */
  readonly ignorePreferences: boolean;
  /** 是否要求按中性起点重试。 */
  readonly neutralRestart: boolean;
}

/** 本地控件命令。 */
export type LocalCommand =
  | { readonly kind: "select"; readonly index: number | null; readonly alsoContinue: boolean }
  | { readonly kind: "withdraw_selection" }
  | { readonly kind: "continue" }
  | { readonly kind: "reject"; readonly reason: "none" | "inaudible" | "original_better" }
  | { readonly kind: "adjust"; readonly mode: "lighter" | "stronger" | "half" }
  | { readonly kind: "apply_whole_hint"; readonly index: number | null }
  | { readonly kind: "undo_committed" }
  | { readonly kind: "remember"; readonly text: string }
  | { readonly kind: "delete_preference" }
  | { readonly kind: "disable_preference" }
  | { readonly kind: "none" };

const noCommit =
  /(?:别|不要|不用|禁止|不许|不)[^，。！？,\n]{0,8}(?:应用|提交|写入|改全曲|动全曲|全曲处理|处理(?:全曲|整首|整曲))/;
const DIGIT: Record<string, number> = { "1": 1, 一: 1, "2": 2, 二: 2, 两: 2 };

function parseNumber(text: string): number | null {
  const match = /([12一二两])/.exec(text);
  return match ? (DIGIT[match[1]!] ?? null) : null;
}

/**
 * 解析本地控件命令；不确定或带评价歧义时返回 none 交给模型。
 *
 * @param text 用户输入
 * @returns 本地命令
 */
export function parseLocalCommand(text: string): LocalCommand {
  const trimmed = text.trim();
  if (!trimmed) return { kind: "none" };
  // 先听/只解释。
  if (/不要处理|别处理|只解释|只分析|只说明|只问|先解释/.test(trimmed)) return { kind: "none" };
  // 长期意图只打开确认卡，不把临时调整、否定或问句当作记忆请求。
  const future =
    /^(?:以后|今后|下次)(?:都)?(?:让)?(?:人声.{0,4}[近远前后]|(?:高频|高音|低音|低频).{0,4}[柔亮轻重多少]|更?清晰|更?耐听|更?暖)/;
  const remember =
    /记住(?:这个|此)?偏好|以后都(?:这样|这么调)|以后我?都(?:喜欢|想|要)|下次也这样|记住.*(?:稍近|柔|暖|清晰|耐听)/;
  if (!/别|不要|不用|不想|吗|[?？]/.test(trimmed) && (remember.test(trimmed) || future.test(trimmed))) {
    return { kind: "remember", text: trimmed };
  }
  if (/忘记.*偏好|删除.*偏好|清除.*(?:偏好|记忆)/.test(trimmed) && !/摇摆|撤/.test(trimmed)) {
    return { kind: "delete_preference" };
  }
  if (/这次(?:不用|别用|不要用)偏好|按中性起点|中性起点再试|这次照原声|忽略(?:长期)?偏好/.test(trimmed)) {
    return { kind: "disable_preference" };
  }
  // 撤销整曲与撤回选择分开。
  if (/撤销(?:上次|刚才|上一次)?(?:的)?全曲|回退全曲|撤销全曲应用|撤销整曲/.test(trimmed)) {
    return { kind: "undo_committed" };
  }
  if (/^(?:撤回|撤销)(?:这次)?(?:选择|投票|选票|这一票)[。！!]?$/.test(trimmed) || trimmed === "撤票") {
    return { kind: "withdraw_selection" };
  }
  if (!noCommit.test(trimmed) && /应用到全曲|应用(?:到)?整(?:首|曲)|直接全曲处理|把.*应用.*全曲/.test(trimmed)) {
    return { kind: "apply_whole_hint", index: parseNumber(trimmed) };
  }
  if (/听不出(?:区别|差别|变化)|没听出(?:区别|差别|变化)|两版一样/.test(trimmed)) {
    return { kind: "reject", reason: "inaudible" };
  }
  if (/还是原来好|还是原声好|不如原声|原声更好/.test(trimmed)) {
    return { kind: "reject", reason: "original_better" };
  }
  if (
    /^(?:都|全)?(?:不合适|不喜欢|不行|不好听|不满意)(?:吧)?[。！!]?$/.test(trimmed) ||
    /^(?:两版)?都不(?:合适|喜欢|行|好听)/.test(trimmed)
  ) {
    return { kind: "reject", reason: "none" };
  }
  if (/一半|减半|轻一半/.test(trimmed)) return { kind: "adjust", mode: "half" };
  if (/再轻一点|轻一点|再弱一点|压得太重|压得还是重|有点重|太重|弱一点/.test(trimmed)) {
    return { kind: "adjust", mode: "lighter" };
  }
  if (/再来一点|再强一点|重一点|再多一点|力度再大|更强一点/.test(trimmed)) {
    return { kind: "adjust", mode: "stronger" };
  }
  // 选 2 / 喜欢 2 / 选它并继续 / 就这版（无歧义的短句）。
  const continueMatch =
    /^(?:我)?(?:选|喜欢|要|就选|就用)\s*([12一二两])\s*(?:吧|了)?[，,\s]*(?:并)?继续(?:微调|听)?[。！!]?$/.exec(
      trimmed,
    );
  if (continueMatch) {
    const index = DIGIT[continueMatch[1]!] ?? null;
    if (index !== null) return { kind: "select", index, alsoContinue: true };
  }
  const selectMatch = /^(?:我)?(?:选|喜欢|要|就选|就用|选它)\s*([12一二两])(?:这版|版|吧|了)?[。！!]?$/.exec(trimmed);
  if (selectMatch) {
    const index = DIGIT[selectMatch[1]!] ?? null;
    if (index !== null) return { kind: "select", index, alsoContinue: false };
  }
  if (/^(?:就这版|就要这个|就选它|喜欢这版|选这版)[。！!]?$/.test(trimmed)) {
    return { kind: "select", index: null, alsoContinue: false };
  }
  if (/^(?:继续|继续微调|再听一轮|继续探索|换一组|再来一版)[。！!]?$/.test(trimmed)) {
    return { kind: "continue" };
  }
  return { kind: "none" };
}

/**
 * 从本轮原话提取明确锁、保留项与只读约束。
 *
 * @param text 原话（含补充）
 * @param base 当前参数
 * @returns 约束集合
 */
export function parseConstraints(text: string, base: ParamState): TurnConstraints {
  const keys: Record<string, LockSpec> = {};
  const descriptions: string[] = [];
  const blocked = new Set<string>();
  const readOnly =
    /(?:不要|别)处理(?!全曲|整首|整曲)|只解释|只分析|只说明|只问|只要解释|如何|为什么|什么是|只读|仅分析|先给建议|^解释|有没有问题|(?:别|不要|禁止)(?:生成|渲染|试听)/.test(
      text,
    ) ||
    (noCommit.test(text) && !/试听|听听|试试|先听|[一二两12]版|预览/.test(text));
  const ignorePreferences = /这次(?:不用|别用|不要用)偏好|这次照原声|忽略(?:长期)?偏好|照原声来/.test(text);
  const neutralRestart = /按中性起点|中性起点再试/.test(text);
  // 保留尾音/别把尾音吃掉 → 降噪深度限制，不是参数锁。
  const protectTail = /尾音|尾音别|别把尾音|吞字|发水|保留尾音/.test(text);
  // 低音保护。
  if (
    /(?:别动|不要动|别改|不要改|保持|保留|别碰|不动)(?:低音|低频)|(?:低音|低频)(?:别动|不要动|保持|别改|还是原样|别碰|不动)/.test(
      text,
    )
  ) {
    keys["eq.target"] = { bands: [0, 1, 2, 3, 4, 5] };
    keys["filter.highPassHz"] = {};
    keys["eq.maxBoost"] = { bands: [0, 1, 2, 3, 4, 5] };
    descriptions.push("低频控制保持不变");
    blocked.add("bass_weight");
    blocked.add("bass");
  }
  // 高频保护。
  if (
    /(?:别动|不要动|别改|不要改|保持|保留|别碰|不动)(?:高音|高频)|(?:高音|高频)(?:别动|不要动|保持|别改|还是原样|别碰)/.test(
      text,
    )
  ) {
    keys["eq.target"] = { bands: [...(keys["eq.target"]?.bands ?? []), 13, 14, 15, 16] };
    keys["deEsser.rangeDb"] = {};
    keys["deEsser.enabled"] = {};
    descriptions.push("高频控制保持不变");
    blocked.add("high_tone");
    blocked.add("treble");
    blocked.add("comfort");
    blocked.add("sibilance");
  }
  // 精确数值：降噪最大衰减设为 1 dB。
  const noiseExact = /(?:降噪|底噪|噪声)(?:最大衰减)?[^0-9]{0,10}(\d+(?:\.\d+)?)\s*(?:dB|分贝)/i.exec(text);
  if (noiseExact) {
    const value = Number(noiseExact[1]);
    keys["denoise.enabled"] = { exact: value > 0 };
    keys["denoise.maxReductionDb"] = { exact: value };
    descriptions.push(`降噪最大衰减锁定为 ${value} dB`);
  }
  // 空间/声场锁：别动立体声宽度。
  if (/(?:别动|不要动|别改|保持|保留)(?:空间|声场|宽度)|(?:空间|声场|宽度)(?:别动|不要动|别改|保持)/.test(text)) {
    keys["stereo.midWidth"] = {};
    keys["stereo.highWidth"] = {};
    descriptions.push("空间宽度保持不变");
    blocked.add("space");
    blocked.add("width");
  }
  // 尾音保护也禁止改空间/混响类强处理。
  if (protectTail) {
    blocked.add("noise_cap");
  }
  void base;
  return {
    locks: { keys, directions: [...blocked], descriptions },
    protectTail,
    blockedDirections: [...blocked],
    readOnly,
    ignorePreferences,
    neutralRestart,
  };
}

/** 离线方向判定。 */
export function detectOfflineDirection(text: string): StudioDirectionId | null {
  // 去掉否定/保护子句，避免“别太刺耳”抢占方向。
  const cleaned = text
    .replace(/(?:别|不要|不能|避免|不用)(?:太|把|让)?(?:刺耳|硬|变闷|闷|变糊|吃掉|改变)[^，。！？,.]*/g, "")
    .replace(/保留尾音|别动低音|低音别动|别动高音|高音别动/g, "");
  if (/降噪|底噪|环境声|噪声|杂音|发水|底噪大/.test(cleaned)) return "noise";
  if (/齿音|咝声|嘶声|sibilance/i.test(cleaned)) return "sibilance";
  if (/瞬态|冲击|起音|底鼓|电音|踢鼓|\bedm\b|有力/i.test(cleaned)) return "transient";
  if (/空间|声场|立体声|声宽|太窄|太宽|展开|包围感/.test(cleaned)) return "space";
  if (/耐听|刺耳|太硬|硬|柔和|柔一点|舒服/.test(cleaned) || /别太刺耳/.test(text)) return "comfort";
  if (/温暖|暖|厚实|厚/.test(cleaned)) return "warmth";
  if (/清晰|通透|糊|浑浊|清楚|闷/.test(cleaned)) return "clarity";
  return null;
}

const SKILL_DIRECTIONS: Record<string, StudioDirectionId | "delivery"> = {
  "live-space": "space",
  "edm-impact": "transient",
  "dialogue-room": "noise",
  "split-sibilance": "sibilance",
  "program-delivery": "delivery",
  "codec-headroom": "delivery",
};

/** 明确点选专项技能时映射到方向或交付目标。 */
export function directionForSkill(skillId: string): StudioDirectionId | "delivery" | null {
  return SKILL_DIRECTIONS[skillId] ?? null;
}

/**
 * 把明确点选的专项技能映射为离线试听计划。
 *
 * @param skillId 技能 ID
 * @returns 方向
 */
export function skillToDirection(skillId: string): StudioDirectionId | null {
  const direction = SKILL_DIRECTIONS[skillId];
  return direction && direction !== "delivery" ? direction : null;
}

/** 预览计划（步骤与网格点一一对应）。 */
export interface OfflinePreviewPlan {
  readonly reply: string;
  readonly steps: readonly {
    readonly tool: "render_preview";
    readonly args: {
      readonly variants: readonly { readonly params: Record<string, unknown> }[];
      readonly present: true;
    };
  }[];
  readonly directionId: StudioDirectionId | null;
  readonly grid: PreferenceGrid | null;
  readonly pointIndices: readonly number[];
  readonly notes: readonly string[];
}

export interface OfflinePlanInput {
  readonly text: string;
  readonly baseParams: ParamState;
  readonly chain: ProcessChain;
  readonly measurement: MeasurementResult | null;
  readonly constraints: TurnConstraints;
  readonly explicitSkillId?: string | null;
  /** 已保存偏好的目标强度比例（0–1，沿方向）或 null。 */
  readonly preferenceBias?: {
    readonly directionId: StudioDirectionId;
    readonly sign: "more" | "less";
    readonly ratio: number;
  } | null;
  readonly roundSeed?: number;
  readonly roundId?: string;
}

export function singlePlan(
  reply: string,
  patch: Record<string, unknown>,
  directionId: StudioDirectionId | null,
  grid: PreferenceGrid | null,
  index: number,
): OfflinePreviewPlan {
  if (Object.keys(patch).length === 0) {
    return { reply, steps: [], directionId, grid, pointIndices: [], notes: [] };
  }
  return {
    reply,
    steps: [{ tool: "render_preview", args: { variants: [{ params: patch }], present: true } }],
    directionId,
    grid,
    pointIndices: [index],
    notes: [],
  };
}

function directionLocked(direction: StudioDirectionId, constraints: TurnConstraints): boolean {
  return constraints.blockedDirections.includes(direction);
}

/**
 * 离线规则生成试听计划（真实渲染仍走同一宿主边界）。
 *
 * @param input 输入
 * @returns 预览计划或说明
 */
export function planOfflinePreview(input: OfflinePlanInput): OfflinePreviewPlan {
  const { text, baseParams: base, measurement, constraints } = input;
  if (constraints.readOnly) {
    return {
      reply: "好，本轮只解释不处理。可用“环境声小一点”“齿音轻一点”“让声音更清晰”等说法让我先给出可试听的两版。",
      steps: [],
      directionId: null,
      grid: null,
      pointIndices: [],
      notes: ["只读请求未调用工具。"],
    };
  }
  const lufsMatch = /(?:响度|声音|处理到|调到|设到)[^0-9-]{0,8}(-?\d+(?:\.\d+)?)\s*(?:lufs|lkfs)/i.exec(text);
  if (lufsMatch) {
    const target = Number(lufsMatch[1]);
    const definition = PARAM_SCHEMA_MAP["loudness.targetLufs"];
    if (definition && Number.isFinite(target)) {
      const validation = validateValue(definition, target);
      if (!validation.ok) {
        return singlePlan(
          `目标响度 ${target} LUFS 超出允许范围（${definition.min}–${definition.max} LUFS），未生成方案。`,
          {},
          null,
          null,
          0,
        );
      }
      const patch: Record<string, unknown> = {
        "loudness.enabled": true,
        "loudness.normalize": true,
        "loudness.preserveInput": false,
        "loudness.targetLufs": target,
      };
      return {
        reply: `先按 ${target} LUFS 做一版片段试听；最终以全曲复测为准。`,
        steps: [{ tool: "render_preview", args: { variants: [{ params: patch }], present: true } }],
        directionId: null,
        grid: null,
        pointIndices: [0],
        notes: ["响度目标需要全曲复测；片段只试听感受。"],
      };
    }
  }
  // 2. 精确数值锁（例如降噪最大衰减设为 1 dB）。
  const exactNoise = constraints.locks.keys["denoise.maxReductionDb"]?.exact;
  if (typeof exactNoise === "number") {
    const definition = PARAM_SCHEMA_MAP["denoise.maxReductionDb"];
    if (definition) {
      const validation = validateValue(definition, exactNoise);
      if (!validation.ok) {
        return singlePlan(
          `降噪最大衰减 ${exactNoise} dB 不符合允许范围（${definition.min}–${definition.max} dB，步长 ${definition.step} dB），未生成方案。`,
          {},
          null,
          null,
          0,
        );
      }
      const grid = buildDirectionGrid("noise", {
        base,
        measurement,
        limits: { min: exactNoise, max: exactNoise, step: 1, useSkillDefaults: false },
      });
      const patch = grid.points[0]?.patch ?? {};
      return singlePlan(`已把降噪最大衰减锁定为 ${exactNoise} dB，只生成这一版片段试听。`, patch, "noise", grid, 0);
    }
  }
  // 3. 方向识别。
  const skillDirection = input.explicitSkillId ? directionForSkill(input.explicitSkillId) : null;
  const detected = skillDirection && skillDirection !== "delivery" ? skillDirection : detectOfflineDirection(text);
  if (detected) {
    if (directionLocked(detected, constraints)) {
      return singlePlan("这个方向已被你本轮的明确要求锁定，我没有生成改动；可以换一个方向。", {}, detected, null, 0);
    }
    const measurementAvailable = measurement ?? null;
    const limits: DirectionLimits = {
      ...(constraints.protectTail && detected === "noise" ? { max: 2 } : {}),
      useSkillDefaults: true,
      ...(constraints.locks.keys["eq.target"]
        ? {
            lockedBands: [...(constraints.locks.keys["eq.target"].bands ?? [])],
          }
        : {}),
    };
    const grid = buildDirectionGrid(detected, {
      base: { ...base },
      measurement: measurementAvailable,
      limits,
    });
    if (grid.points.length === 0) {
      return singlePlan("当前素材和约束下没有可安全调整的自由度。", {}, detected, grid, 0);
    }
    const nonEmpty = grid.points.filter((point) => Object.keys(point.patch).length > 0);
    if (nonEmpty.length === 0) {
      if (detected === "space") {
        return singlePlan("当前音频为单声道或存在明显相位风险，已锁住空间宽度，未生成方案。", {}, detected, grid, 0);
      }
      return singlePlan("当前素材已接近该方向的边界，没有进一步可安全调整的余地。", {}, detected, grid, 0);
    }
    if (grid.points.length === 1) {
      const point = grid.points[0]!;
      return singlePlan(`「${grid.label}」在当前约束下只有一版可行设置。`, point.patch, detected, grid, 0);
    }
    let proposal: number | undefined;
    if (input.preferenceBias && input.preferenceBias.directionId === detected) {
      const n = grid.points.length;
      const ratio = input.preferenceBias.sign === "less" ? 0 : input.preferenceBias.ratio;
      proposal = Math.round(ratio * (n - 1));
    }
    const pair = firstRoundPair(grid, {
      ...(input.roundSeed !== undefined ? { seed: input.roundSeed } : {}),
      ...(input.roundId !== undefined ? { roundId: input.roundId } : {}),
      ...(proposal !== undefined ? { proposal } : {}),
    });
    const usable = pair.filter((index) => Object.keys(grid.points[index]?.patch ?? {}).length > 0);
    if (usable.length === 0) {
      return singlePlan("当前约束下没有可听的变化。", {}, detected, grid, 0);
    }
    const reply = `先在当前片段里试${usable.length === 2 ? "两" : "一"}版「${grid.label}」，听感由你决定。`;
    return {
      reply,
      steps: [
        {
          tool: "render_preview",
          args: {
            variants: usable.map((index) => ({ params: { ...grid.points[index]!.patch } as Record<string, unknown> })),
            present: true,
          },
        },
      ],
      directionId: detected,
      grid,
      pointIndices: usable,
      notes: constraints.protectTail ? ["已保留尾音并限制降噪深度"] : [],
    };
  }
  if (skillDirection === "delivery") {
    return singlePlan(
      "节目响度/编码余量需要全曲测量确认；请告诉我目标 LUFS 或 dBTP，我会先做片段试听，最终以全曲复测为准。",
      {},
      null,
      null,
      0,
    );
  }
  return singlePlan(
    "你想修复、母带、诊断、对比、解释还是导出？可以先说希望听到的变化，例如“环境声小一点，别把尾音吃掉”。",
    {},
    null,
    null,
    0,
  );
}

/**
 * 本地同轴继续：根据当前偏好状态与显式调整派生下一轮（零模型调用）。
 *
 * @param grid 当前方向网格
 * @param state 偏好状态
 * @param mode 显式调整或统计提案
 * @returns 新挑战者下标或 null
 */
export function nextLocalPoint(
  grid: PreferenceGrid,
  state: PreferenceState,
  mode: "lighter" | "stronger" | "half" | "explore",
): number | null {
  const reference = state.reference;
  if (reference === null) return null;
  if (mode === "explore") return selectNextChallenger(grid, state);
  return explicitChallenger(grid, reference, mode, { baseValue: grid.points[0]?.value ?? 0, rejected: state.rejected });
}
