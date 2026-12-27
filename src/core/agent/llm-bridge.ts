/**
 * Agent 与 LLM 的桥接：上下文摘要、提示构造、计划 → 参数补丁。
 *
 * 只发送文本摘要；禁止发送 PCM、音频、频谱原始数组或完整文件路径。
 */
import type { GatewayMessage } from "../llm/gateway";
import { AGENT_DEFAULTS, validBudget } from "../llm/limits";
import type { MeasurementResult } from "../measure/types";
import type { ParamState } from "../params/types";
import { PARAM_SCHEMA_MAP } from "../params/schema/index";
import { getTool } from "./tools";
import { APPLY_RULES, isResultTool } from "./plan-preflight";
import type { AgentProtocolResponse } from "./protocol";
import type { SkillTurn } from "./skills/types";

/** 只读工具集合（宿主可直接用现有数据回应）。 */
export const READ_ONLY_TOOLS: readonly string[] = [
  "inspect_file",
  "measure_audio",
  "diagnose_audio",
  "get_param_schema",
  "compare_metrics",
  "evaluate_result",
  "evaluate_goal",
  "explain_parameter",
  "list_workspace",
  "probe_video",
  "verify_mux",
];

/**
 * 判断是否破坏性/写操作工具。
 *
 * @param tool 工具名
 * @returns 是否需要人工确认
 */
export function isDestructiveTool(tool: string): boolean {
  return getTool(tool)?.requiresApproval === true;
}

/** 上下文摘要（仅文本）。 */
export interface AgentContextSummary {
  /** 文件名（仅名称，不含路径）。 */
  readonly fileName: string | null;
  /** 音频信息摘要。 */
  readonly audioInfo: string | null;
  /** 诊断汇总码。 */
  readonly summaryCode: string | null;
  /** 诊断码列表。 */
  readonly codes: readonly string[];
  /** 关键测量指标。 */
  readonly metrics: Readonly<Record<string, number>>;
  /** 非默认参数（键 → 值）。 */
  readonly activeParams: Readonly<Record<string, unknown>>;
  /** 选区（采样）。 */
  readonly selection: { readonly startSample: number; readonly endSample: number } | null;
}

/**
 * 将测量结果压缩为文本摘要指标。
 *
 * @param measurement 测量
 * @returns 指标
 */
export function summarizeMeasurement(measurement: MeasurementResult): Record<string, number> {
  return {
    lufs: round(measurement.lufs),
    lra: round(measurement.lra),
    truePeakDbtp: round(measurement.truePeakDbtp),
    peakDb: round(measurement.peakDb),
    crestDb: round(measurement.crestDb),
    mudDb: round(measurement.mudDb),
    harshDb: round(measurement.harshDb),
    hfCutoffHz: round(measurement.hfCutoffHz),
    clippingCount: measurement.clipping.count,
    correlation: round(measurement.correlation),
    snrDb: round(measurement.repair.snrDb),
    noiseFloorDb: round(measurement.repair.noiseFloorDb),
    sibilanceRatio: round(measurement.repair.sibilanceRatio),
  };
}

/**
 * 保留两位小数。
 *
 * @param value 数值
 * @returns 数值
 */
function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : -120;
}

/**
 * 收集非默认参数（限制数量，避免提示过长）。
 *
 * @param params 参数
 * @param limit 上限
 * @returns 非默认参数
 */
export function collectActiveParams(params: ParamState, limit = 24): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(params)) {
    if (entry.source === "default") {
      continue;
    }
    output[key] = entry.value;
    if (Object.keys(output).length >= limit) {
      break;
    }
  }
  return output;
}

/**
 * 构造系统提示。
 *
 * @param maxToolCalls 当前工具调用预算
 * @returns 提示
 */
export function buildSystemPrompt(maxToolCalls = AGENT_DEFAULTS.maxToolCalls): string {
  const limit = validBudget("maxToolCalls", maxToolCalls) ? maxToolCalls : AGENT_DEFAULTS.maxToolCalls;
  return [
    "你是 AudioLens 的音频修复 Agent。只输出 JSON 对象，字段只能是 reply、goal、plan。",
    "reply：给用户的中文说明，1–4000 字符。",
    "goal：可选，type 取 loudness/clarity/noise/deess/warmth/broadcast/custom；target 与 tolerance 为数字对象；constraints 取 no_clipping/no_nan/no_output_over_1/no_regression/param_range；measurable 为布尔值。",
    `plan：可选，mode 取 direct/suggest/confirm；steps 为 1–${limit} 个对象，每项包含 stepId、tool、args、reason、requiresApproval。stepId 必须唯一。`,
    "direct 只允许可逆操作，必须带可度量 goal。导出已有结果时单独使用 export_audio，mode 为 confirm，requiresApproval=true，args 为 {}。不要生成审批令牌。",
    "只咨询时只返回 reply。需要调整时把修改合并为一次 apply_params。解释参数用 args.paramKey，撤销用 args.transactionId，未提供事务 ID 时提示用户点击撤销。",
    "apply_params 的 args 必须是 { params: { 参数键: 值 } }，参数键必须在给定的有效参数列表中。",
    APPLY_RULES,
    "禁止输出音频数据、文件路径、密钥或任何未列出的字段；禁止声称已经达标——达标由宿主测量后判定。",
  ].join("\n");
}

/**
 * 构造用户提示。
 *
 * @param context 上下文摘要
 * @param userText 用户原文
 * @param validParamKeys 有效参数键
 * @returns 提示
 */
export function buildUserPrompt(
  context: AgentContextSummary,
  userText: string,
  validParamKeys: readonly string[],
): string {
  return [
    `用户请求：${userText}`,
    `文件：${context.fileName ?? "未导入"}`,
    `音频：${context.audioInfo ?? "未知"}`,
    `诊断：${context.summaryCode ?? "未诊断"}；问题码：${context.codes.join(",") || "无"}`,
    `关键指标：${JSON.stringify(context.metrics)}`,
    `当前非默认参数：${JSON.stringify(context.activeParams)}`,
    context.selection ? `选区：${context.selection.startSample}–${context.selection.endSample} 采样` : "选区：无",
    `有效参数键：${validParamKeys.join(",")}`,
    "可用工具：inspect_file,measure_audio,diagnose_audio,get_param_schema,compare_metrics,evaluate_result,evaluate_goal,explain_parameter,apply_params,rollback_params,export_audio",
  ].join("\n");
}

/**
 * 构造消息列表。
 *
 * @param context 上下文
 * @param userText 用户原文
 * @param validParamKeys 有效参数键
 * @param turn 专项动作上下文
 * @param maxToolCalls 当前工具调用预算
 * @returns 消息
 */
export function buildAgentMessages(
  context: AgentContextSummary,
  userText: string,
  validParamKeys: readonly string[],
  turn?: SkillTurn | null,
  maxToolCalls = AGENT_DEFAULTS.maxToolCalls,
): GatewayMessage[] {
  if (turn?.skill) {
    const guidance = [
      '你是 AudioLens 混音顾问。只返回 JSON 对象 {"reply":"一句中文听辨建议"}。',
      "禁止输出计划、工具调用或声称已经执行。依据给定测量，不虚构频谱、听感或段落位置。",
      turn.skill.instruction,
    ].join("\n");
    return [
      { role: "system", content: guidance },
      {
        role: "user",
        // 部分上游中转会丢弃 system 消息（2026-12-28 实测），把同一份约束复述到用户消息里。
        content: `${JSON.stringify({ request: userText, decision: turn.message, metrics: context.metrics })}\n\n${guidance}`,
      },
    ];
  }
  const system = buildSystemPrompt(maxToolCalls);
  return [
    { role: "system", content: system },
    // 部分上游中转会丢弃 system 消息（2026-12-28 实测），把同一份约束复述到用户消息里。
    { role: "user", content: `${buildUserPrompt(context, userText, validParamKeys)}\n\n${system}` },
  ];
}

/**
 * 从协议响应中提取参数补丁：合并 apply_params.args.params。
 *
 * @param response 协议响应
 * @returns 补丁与被忽略的步骤说明
 */
export function extractPatchFromProtocol(response: AgentProtocolResponse): {
  readonly patch: Record<string, unknown>;
  readonly notes: readonly string[];
} {
  const patch: Record<string, unknown> = {};
  const notes: string[] = [];
  for (const step of response.plan?.steps ?? []) {
    if (step.tool !== "apply_params") {
      continue;
    }
    const rawParams = step.args["params"];
    if (typeof rawParams !== "object" || rawParams === null || Array.isArray(rawParams)) {
      notes.push(`步骤 ${step.stepId} 的 apply_params.params 不是对象，已忽略`);
      continue;
    }
    for (const [key, value] of Object.entries(rawParams)) {
      if (!Object.prototype.hasOwnProperty.call(PARAM_SCHEMA_MAP, key)) {
        notes.push(`参数 ${key} 不存在，已忽略`);
        continue;
      }
      patch[key] = value;
    }
  }
  return { patch, notes };
}

/**
 * 校验参数键是否都在 schema 中。
 *
 * @param keys 键
 * @returns 非法键
 */
export function invalidParamKeys(keys: readonly string[]): readonly string[] {
  return keys.filter((key) => !Object.prototype.hasOwnProperty.call(PARAM_SCHEMA_MAP, key));
}

/** 只读工具可用的宿主快照。 */
export interface ToolHostSnapshot {
  /** 文件名。 */
  readonly fileName: string | null;
  /** 音频信息摘要。 */
  readonly audioInfo: string | null;
  /** 关键指标。 */
  readonly metrics: Readonly<Record<string, number>> | null;
  /** 诊断汇总码。 */
  readonly summaryCode: string | null;
  /** 诊断码。 */
  readonly codes: readonly string[];
  /** 有效参数数量。 */
  readonly paramCount: number;
  /** 最近一次评估摘要。 */
  readonly evaluation: string | null;
}

/**
 * 用真实宿主数据描述只读工具结果；缺实现时明确失败。
 *
 * @param tool 工具名
 * @param args 参数
 * @param snapshot 宿主快照
 * @returns 结果摘要或错误
 */
export function describeReadOnlyTool(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  snapshot: ToolHostSnapshot,
): { readonly ok: true; readonly summary: string } | { readonly ok: false; readonly error: string } {
  if (!READ_ONLY_TOOLS.includes(tool)) {
    return { ok: false, error: `工具 ${tool} 不是只读工具` };
  }
  if (tool === "inspect_file") {
    return {
      ok: true,
      summary: `${snapshot.fileName ?? "未导入"}；${snapshot.audioInfo ?? "音频信息未知"}`,
    };
  }
  if (tool === "measure_audio") {
    return snapshot.metrics
      ? {
          ok: true,
          summary: `LUFS ${snapshot.metrics["lufs"] ?? "—"}，真峰值 ${snapshot.metrics["truePeakDbtp"] ?? "—"} dBTP`,
        }
      : { ok: false, error: "尚未完成测量" };
  }
  if (tool === "diagnose_audio") {
    return snapshot.summaryCode
      ? { ok: true, summary: `${snapshot.summaryCode}；问题码 ${snapshot.codes.join(",") || "无"}` }
      : { ok: false, error: "尚未完成诊断" };
  }
  if (tool === "get_param_schema") {
    return { ok: true, summary: `当前处理链有效参数 ${snapshot.paramCount} 个` };
  }
  if (tool === "explain_parameter") {
    const key = typeof args["paramKey"] === "string" ? args["paramKey"] : "";
    const definition = Object.prototype.hasOwnProperty.call(PARAM_SCHEMA_MAP, key) ? PARAM_SCHEMA_MAP[key] : undefined;
    return definition
      ? {
          ok: true,
          summary: `${key}：${definition.label}（${definition.type}，范围 ${String(definition.min ?? "—")}–${String(definition.max ?? "—")}）`,
        }
      : { ok: false, error: `未知参数：${key}` };
  }
  if (isResultTool(tool)) {
    return snapshot.evaluation ? { ok: true, summary: snapshot.evaluation } : { ok: false, error: "尚无可用评估结果" };
  }
  return { ok: false, error: `工具 ${tool} 在本版本未接入宿主实现` };
}
