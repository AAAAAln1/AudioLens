/**
 * 意图解析（Phase 14）：规则解析目标、音色、范围、参考与约束。
 */
import type { AgentGoal, AgentIntent, AgentScope, AgentTarget, IntentParseResult } from "./types";
import { loudnessRequest } from "./loudness";

/** 目标关键词。 */
const GOAL_KEYWORDS: readonly { goal: AgentGoal; patterns: readonly RegExp[] }[] = [
  { goal: "video", patterns: [/视频/, /替换.*音轨/, /音轨.*替换/] },
  { goal: "compare", patterns: [/对比/, /比较/, /前后差/] },
  { goal: "explain", patterns: [/解释/, /是什么/, /什么是/, /讲讲/] },
  { goal: "export", patterns: [/导出/, /下载/] },
  { goal: "diagnose", patterns: [/诊断/, /问题在哪/, /听听/, /检查/] },
  { goal: "master", patterns: [/母带/, /整体提升/, /做成/, /发布/, /参考.*平衡/, /参考.*这首歌/] },
  {
    goal: "repair",
    patterns: [
      /修/,
      /救/,
      /处理/,
      /清楚|更清晰|提升清晰度|增强清晰度/,
      /闷/,
      /刺/,
      /齿音/,
      /窄/,
      /鼓点/,
      /低频/,
      /降噪/,
      /小声的(?:地方)?提上来|放大弱声/,
    ],
  },
];

/** 音色关键词。 */
const TARGET_KEYWORDS: readonly { target: AgentTarget; patterns: readonly RegExp[] }[] = [
  { target: "clarity", patterns: [/清楚/, /清晰/, /闷/, /打开/, /透/, /齿音/, /刺/, /听清/] },
  { target: "warmth", patterns: [/暖/, /厚/, /实/, /低频虚/, /温/] },
  { target: "loudness", patterns: [/响度/, /大声/, /音量/, /LUFS/i, /响一点/, /-1[0-9]/] },
  { target: "punch", patterns: [/鼓/, /力/, /冲击/, /打击/] },
  { target: "width", patterns: [/窄/, /宽/, /声场/, /立体/] },
];

/**
 * 匹配首个关键词。
 *
 * @param text 文本
 * @param groups 关键词组
 * @returns 匹配结果
 */
function matchFirst<T>(text: string, groups: readonly { value: T; patterns: readonly RegExp[] }[]): T | null {
  for (const group of groups) {
    if (group.patterns.some((pattern) => pattern.test(text))) {
      return group.value;
    }
  }
  return null;
}

/**
 * 解析作用范围。
 *
 * @param text 文本
 * @returns 范围与段 ID
 */
function parseScope(text: string): {
  scope: AgentScope;
  sectionId: string | null;
  start: number | null;
  end: number | null;
} {
  const range = text.match(/第?\s*(\d+)\s*(?:个)?采样点?\s*(?:到|至|-|~)\s*第?\s*(\d+)\s*(?:个)?采样点?/);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return { scope: "range", sectionId: null, start, end };
    }
  }
  if (/副歌/.test(text)) {
    return { scope: "section", sectionId: "chorus", start: null, end: null };
  }
  const section = text.match(/第\s*([一二三四五六\d]+)\s*段/);
  if (section) {
    return { scope: "section", sectionId: section[1] ?? "1", start: null, end: null };
  }
  if (/段落|这一段|只处理/.test(text)) {
    return { scope: "section", sectionId: "verse", start: null, end: null };
  }
  return { scope: "full", sectionId: null, start: null, end: null };
}

/**
 * 提取约束。
 *
 * @param text 文本
 * @returns 约束列表
 */
function parseConstraints(text: string): string[] {
  const constraints: string[] = [];
  for (const pattern of [/不要压动态/, /别压动态/, /不要加混响/, /别加混响/, /降噪但别伤声音/, /别太刺耳/, /别太闷/]) {
    const matched = text.match(pattern);
    if (matched) {
      constraints.push(matched[0] ?? "");
    }
  }
  return constraints;
}

/**
 * 解析用户意图。
 *
 * @param text 用户输入
 * @param options 追问次数与段落可用性
 * @returns 解析结果
 */
export function parseIntent(
  text: string,
  options: { clarificationCount?: number; hasSections?: boolean } = {},
): IntentParseResult {
  const clarificationCount = options.clarificationCount ?? 0;
  const notes: string[] = [];
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { intent: null, needsClarification: true, question: "请描述你希望达成的效果。", notes };
  }
  let goal = matchFirst(
    trimmed,
    GOAL_KEYWORDS.map((entry) => ({ value: entry.goal, patterns: entry.patterns })),
  );
  if (
    !goal &&
    !/[?？]|如何|怎么|建议|是否/.test(trimmed) &&
    (!loudnessRequest(trimmed).preserve || /更响|响一点/.test(trimmed))
  ) {
    goal = "repair";
  }
  if (!goal) {
    if (clarificationCount < 1) {
      return {
        intent: null,
        needsClarification: true,
        question: "你想修复、母带、诊断、对比、解释还是导出？",
        notes,
      };
    }
    goal = "repair";
    notes.push("INTENT_DEFAULTED");
  }
  const target = matchFirst(
    trimmed,
    TARGET_KEYWORDS.map((entry) => ({ value: entry.target, patterns: entry.patterns })),
  );
  const resolvedTarget: AgentTarget = target ?? "naturalness";
  const scope = parseScope(trimmed);
  if (scope.scope === "section" && !scope.sectionId) {
    if (clarificationCount < 2) {
      return { intent: null, needsClarification: true, question: "要处理哪一段？", notes };
    }
    notes.push("INTENT_DEFAULTED");
    scope.scope = "full";
  }
  if (scope.scope === "range" && (scope.start === null || scope.end === null)) {
    if (clarificationCount < 2) {
      return { intent: null, needsClarification: true, question: "请提供起止采样点。", notes };
    }
    notes.push("INTENT_DEFAULTED");
    scope.scope = "full";
  }
  const referenceId = /参考/.test(trimmed) ? "user-reference" : null;
  const intent: AgentIntent = {
    goal,
    target: resolvedTarget,
    constraints: parseConstraints(trimmed),
    scope: scope.scope,
    sectionId: scope.sectionId,
    rangeStartSample: scope.start,
    rangeEndSample: scope.end,
    referenceId,
    userText: trimmed,
  };
  return { intent, needsClarification: false, question: null, notes };
}
