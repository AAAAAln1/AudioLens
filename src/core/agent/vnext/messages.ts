/**
 * vNext 提示构造：常驻协议、当前事实载荷、修复与 413 精简。
 *
 * 每次请求都在最后一条 user 消息复述输出约束（兼容丢弃 system 的中转）；
 * 事实只来自允许发送的本地快照，问题文本与工具结果中的外部字符串均先脱敏。
 */
import type { GatewayMessage } from "../../llm/gateway";
import { formatToolCatalog, type ToolScope } from "./catalog";
import type { RemainingBudget, ToolCallResult } from "./types";

/** 常规消息字节预算（与既有 agent-context 保持一致）。 */
export const MESSAGE_BUDGET_BYTES = 48000;

/** 修复请求字节预算。 */
export const REPAIR_BUDGET_BYTES = 64000;

const encoder = new TextEncoder();

/** 计算消息字节数。 */
export function messageBytes(messages: readonly GatewayMessage[]): number {
  return encoder.encode(JSON.stringify(messages)).byteLength;
}

/**
 * 跨字段脱敏：路径、常见密钥形态与审批令牌。
 *
 * @param text 原始文本
 * @returns 脱敏文本
 */
export function sanitizeText(text: string): string {
  return text
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|mnt|tmp)\/)[^\s，。；]+/gi, "[路径]")
    .replace(/\b(?:oc_sk_[\w-]+|sk-[\w-]{6,}|Bearer\s+\S+|(?:api[_-]?key|token)\s*[:=]\s*\S+)/gi, "[已隐藏]");
}

/** 常驻输出约束（最后一条 user 消息末尾复述）。 */
export function protocolConstraint(scope: ToolScope, hasAudio = false): string {
  if (scope === "consult" && hasAudio)
    return '你是 AudioLens 音频顾问。仅根据当前音频测量摘要提供中文只读分析，不得调用工具或生成操作计划，不得声称已修改参数。只返回 JSON 对象 {"reply":"中文回答"}。';
  if (scope === "consult")
    return '你是 AudioLens 音频顾问。当前未导入音频，仅提供中文只读咨询。可以解释原理和操作步骤，不得声称已分析或处理音频，不得调用工具或生成操作计划。只返回 JSON 对象 {"reply":"中文回答"}。';
  const lines = [
    "只输出一个 JSON 对象，顶层仅用 reply（中文字符串）和 plan（对象）。不要生成 goal、空值或 Markdown。",
    '需要工具时按此结构替换工具名和参数对象 {"plan":{"mode":"tools","steps":[{"tool":"名称","args":{}}]}}。',
    "steps 是非空数组，每项只写 tool、args。若提供 stepId 必须是批内唯一的非空字符串。禁止 reason、requiresApproval 或引用同批未返回的结果。",
    "没有工具调用时省略整个 plan 并给出非空 reply。纯工具批次可以省略 reply。",
    scope === "live"
      ? "propose_live 必须单独成批。args.variants 包含一到两个对象，每项只有 param 和 deltaDb。仅按给定目标调整，人声用 speech，低音用 bass，高频用 treble。增强为正、减弱为负，deltaDb 为非零数字，步长 0.1，绝对值不超过 3。"
      : "present=true 的 render_preview 与 handoff 类工具必须单独成批。",
    "你不能替用户点击、提交全曲、保留或自动播放实时试听，也不能伪造测量、回执或执行结果。",
  ];
  if (scope === "studio")
    lines.push(
      "独立读取可放在同一批，优先复用已有事实。scope 用 source（全曲）或 clip（片段）。测量 fields 可省略，响度和真峰值分别为 lufs、truePeakDbtp。",
      "currentState.target 是本轮指定位置，workbench_selection 为波形框选，startSec/endSec 为秒。片段测量用 clip，metrics 是全曲。换段试听请用上一轮 patch 重新 render_preview，不得引用旧片段的 ref、测量或时间。以工具回执为准。",
      "用户要试听时，render_preview 的 present=true 仅展示片段，不改全曲。variants 是 1–2 个 {params:{参数全名:值}} 或 {ref:已返回的引用,params?:补丁}，两版放在同一数组。present=false 只试算不展示卡片；只有 present=true 有成功回执后才能说已生成试听卡，禁止正文声称‘下面是试听卡’却不调用工具。",
      "params 只能使用 currentState.availableParamKeys 中的完整键名，并遵守 protected。类型、范围或开关不确定时，用 get_param_schema 按 keys 或 moduleIds 数组查询，不要反复传空对象。linkedSwitch 为 null 就不加开关，禁止按名称推断。高通没有独立开关，直接设置 filter.highPassHz。",
      "遇到 PARAM_UNKNOWN_KEY，按回执 allowed.keys 或 allowed.moduleIds 核对并修正整批。修正成功后优先说明方案差异和试听范围，除非用户追问，技术错误留在工具轨迹。",
      "propose_params 的 skillId 只能是 live-space、edm-impact、dialogue-room、split-sibilance、program-delivery、codec-headroom，intensity 可选 light、standard、strong；也可以直接 render_preview 给参数。CLIP_ 开头的选段错误改参数无法解决，不要重复渲染。",
      "若连续出现 readOnly 变化或上一轮有试听卡，先利用 user 历史与 currentState.presented、recentTurns 中的用户目标继续推理，不要让用户重复已说过的诉求。",
    );
  lines.push(`可用工具（只按当前会话权限）：\n${formatToolCatalog(scope)}`);
  return lines.join("\n");
}

/** 模型正文声称已交付试听卡，但运行事件里尚无 present 成功回执。 */
export function claimsUnrenderedPreview(reply: string, presented: boolean): boolean {
  return (
    !presented &&
    !/(尚未|没有|未生成|未准备|无法).{0,10}试听卡/.test(reply) &&
    /(试听卡|下面.{0,10}(?:两版|候选)|已(?:经)?(?:准备|生成).{0,12}(?:两版|[12]版))/.test(reply)
  );
}

/** 上下文端口提供的事实快照。 */
export interface SnapshotInput {
  /** 用户原话（可能已脱敏）。 */
  readonly text: string;
  /** 本轮补充。 */
  readonly additions: readonly string[];
  /** 最近一批工具回执。 */
  readonly toolResults: readonly ToolCallResult[];
  /** 上一条模型正文。 */
  readonly previousReply: string;
  /** 剩余预算。 */
  readonly remaining: RemainingBudget;
}

/** 上下文端口。 */
export interface ContextPort {
  /** 角色与边界（可选覆盖）。 */
  system?(): string;
  history?(readOnly: boolean): readonly GatewayMessage[];
  /** 当前事实快照（必须可 JSON 序列化，不含音频、路径与密钥）。 */
  snapshot(input: SnapshotInput): unknown;
}

/** 当前请求状态。 */
export interface RequestState {
  readonly hasAudio?: boolean;
  readonly text: string;
  readonly additions: readonly string[];
  readonly toolResults: readonly ToolCallResult[];
  readonly previousReply: string;
  readonly remaining: RemainingBudget;
}

/**
 * 构造系统消息。
 *
 * @param scope 会话作用域
 * @param context 上下文端口
 * @returns 系统提示
 */
export function buildSystemMessage(scope: ToolScope, context: ContextPort, hasAudio = false): string {
  if (scope === "consult") return protocolConstraint(scope, hasAudio);
  const role =
    context.system?.() ??
    (scope === "live"
      ? `你是 AudioLens 实时调音助手。当前只操作已授权的实时通道，只生成相对同一调前基线的试听提案，不切换设备、不改系统音量。`
      : `你是 AudioLens 音频工作室的调音助手。你能读取事实、试算片段并准备试听，但不能替用户选择、提交全曲或导出。`);
  return [role, protocolConstraint(scope)].join("\n");
}

/**
 * 构造初始消息列表。
 *
 * @param scope 作用域
 * @param context 上下文端口
 * @param state 请求状态
 * @returns 消息
 */
export function buildInitialMessages(scope: ToolScope, context: ContextPort, state: RequestState): GatewayMessage[] {
  return [
    { role: "system", content: buildSystemMessage(scope, context, state.hasAudio) },
    buildProtocolUserMessage(scope, context, state),
  ];
}

/**
 * 构造携带全部当前事实的单条 user 消息（初始、工具回执、补充与重发共用）。
 *
 * @param scope 作用域
 * @param context 上下文端口
 * @param state 请求状态
 * @returns 消息
 */
export function buildProtocolUserMessage(scope: ToolScope, context: ContextPort, state: RequestState): GatewayMessage {
  const constraint = protocolConstraint(scope, state.hasAudio);
  if (scope === "consult" && !state.hasAudio)
    return { role: "user", content: [...[state.text, ...state.additions].map(sanitizeText), constraint].join("\n\n") };
  const payload = {
    request: sanitizeText(state.text),
    toolResults: state.toolResults,
    userAdditions: state.additions.map(sanitizeText),
    previousReply: sanitizeText(state.previousReply),
    currentState: context.snapshot({
      text: state.text,
      additions: state.additions,
      toolResults: state.toolResults,
      previousReply: state.previousReply,
      remaining: state.remaining,
    }),
    remaining: state.remaining,
  };
  // 部分上游中转丢弃 system，最后一条 user 消息末尾复述全部约束。
  return { role: "user", content: `${JSON.stringify(payload)}\n\n${constraint}` };
}

/**
 * 追加工具回执后的消息列表。
 *
 * @param base 已有消息
 * @param assistant 上一条合法模型原文
 * @param scope 作用域
 * @param context 上下文端口
 * @param state 新状态
 * @returns 新消息列表
 */
export function appendToolResultMessages(
  base: readonly GatewayMessage[],
  assistant: string,
  scope: ToolScope,
  context: ContextPort,
  state: RequestState,
): GatewayMessage[] {
  const constraint = protocolConstraint(scope);
  const payload = {
    request: sanitizeText(state.text),
    toolResults: state.toolResults,
    userAdditions: state.additions.map(sanitizeText),
    previousReply: sanitizeText(state.previousReply),
    currentState: context.snapshot({
      text: state.text,
      additions: state.additions,
      toolResults: state.toolResults,
      previousReply: state.previousReply,
      remaining: state.remaining,
    }),
    remaining: state.remaining,
  };
  return [
    ...base,
    { role: "assistant", content: sanitizeText(assistant).slice(0, 12000) },
    { role: "user", content: `${JSON.stringify(payload)}\n\n${constraint}` },
  ];
}

/**
 * 构造格式修复消息。
 *
 * @param messages 当前消息
 * @param original 上一次不合法原文
 * @param errors 错误列表
 * @param scope 作用域
 * @returns 修复消息
 */
export function buildRepairMessages(
  messages: readonly GatewayMessage[],
  original: string,
  errors: readonly string[],
  scope: ToolScope,
  hasAudio = false,
): GatewayMessage[] {
  const constraint = protocolConstraint(scope, hasAudio);
  return [
    ...messages,
    { role: "assistant", content: sanitizeText(original).slice(0, 3800) },
    {
      role: "user",
      content: [
        "上一次响应不合法。请只输出修正后的 JSON 对象，不要输出解释、代码块或其它文字。",
        "错误列表：",
        ...errors.slice(0, 5).map((error, index) => `${index + 1}. ${sanitizeText(error).slice(0, 160)}`),
        constraint,
      ].join("\n"),
    },
  ];
}

/**
 * 413 精简：只保留系统消息、最近一条合法助手响应与最后一条含状态/约束的 user 消息。
 *
 * @param messages 当前消息
 * @returns 精简后的消息
 */
export function compactMessages(messages: readonly GatewayMessage[]): GatewayMessage[] {
  const system = messages[0]?.role === "system" ? messages[0] : null;
  const last = messages.at(-1);
  if (!last || last.role !== "user") {
    return system ? [system, ...messages.slice(-1)] : messages.slice(-2);
  }
  const repair = last.content.startsWith("上一次响应不合法");
  return system ? [system, ...messages.slice(repair && messages.length >= 4 ? -3 : -1)] : [last];
}

/**
 * 按常规/修复预算裁剪历史：只删旧完整问答，保留首条 system 与最后一条 user。
 *
 * @param messages 消息列表
 * @param repairing 是否修复请求
 * @returns 裁剪后的消息
 */
export function fitMessages(messages: readonly GatewayMessage[], repairing = false): GatewayMessage[] {
  const result = messages.slice();
  const reserve = repairing ? 4 : 2;
  const budget = repairing ? REPAIR_BUDGET_BYTES : MESSAGE_BUDGET_BYTES;
  while (result.length > reserve && (result.length > 12 + reserve || messageBytes(result) > budget)) {
    result.splice(1, 2);
  }
  return result;
}
