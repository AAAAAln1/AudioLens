/**
 * Agent 协议：校验模型输出 { reply, goal, plan }。
 *
 * 只允许白名单字段与工具；不信任模型输出，宿主校验后才执行。
 * 权限模式由宿主与用户设置决定，模型无法通过输出改变权限。
 */
import { AGENT_CONFIG_LIMITS } from "../llm/limits";
import type { AgentConstraint, AgentGoalSpec, AgentGoalType } from "./types";
import { getTool, TOOL_NAMES } from "./tools";

/** 计划模式。 */
export type AgentPlanMode = "direct" | "suggest" | "confirm";

/** 协议步骤。 */
export interface AgentProtocolStep {
  /** 步骤 ID。 */
  readonly stepId: string;
  /** 工具名。 */
  readonly tool: string;
  /** 参数。 */
  readonly args: Readonly<Record<string, unknown>>;
  /** 理由。 */
  readonly reason: string;
  /** 是否要求人工确认。 */
  readonly requiresApproval: boolean;
}

/** 协议目标。 */
export interface AgentProtocolGoal {
  /** 目标类型。 */
  readonly type: AgentGoalType;
  /** 目标值。 */
  readonly target: Readonly<Record<string, number>>;
  /** 容差。 */
  readonly tolerance: Readonly<Record<string, number>>;
  /** 约束。 */
  readonly constraints: readonly AgentConstraint[];
  /** 是否可客观度量。 */
  readonly measurable: boolean;
}

/** 协议响应。 */
export interface AgentProtocolResponse {
  /** 面向用户的说明。 */
  readonly reply: string;
  /** 可度量目标。 */
  readonly goal: AgentProtocolGoal | null;
  /** 执行计划。 */
  readonly plan: { readonly mode: AgentPlanMode; readonly steps: readonly AgentProtocolStep[] } | null;
}

/** 解析结果。 */
export type AgentProtocolParseResult =
  | { readonly ok: true; readonly value: AgentProtocolResponse }
  | { readonly ok: false; readonly errors: readonly string[] };

/** 允许的目标类型。 */
const GOAL_TYPES: readonly AgentGoalType[] = ["loudness", "clarity", "noise", "deess", "warmth", "broadcast", "custom"];

/** 允许的约束。 */
const CONSTRAINTS: readonly AgentConstraint[] = [
  "no_clipping",
  "no_nan",
  "no_output_over_1",
  "no_regression",
  "param_range",
];

/** 允许的顶层字段。 */
const TOP_LEVEL_KEYS = ["reply", "goal", "plan"];

/** 允许的计划模式。 */
const PLAN_MODES: readonly AgentPlanMode[] = ["direct", "suggest", "confirm"];

/** 单次计划最大步骤数。 */
export const MAX_PLAN_STEPS = AGENT_CONFIG_LIMITS.maxToolCalls.max;

/**
 * 判断是否为普通对象。
 *
 * @param value 任意值
 * @returns 是否为对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验数字记录。
 *
 * @param value 值
 * @param label 字段名
 * @param errors 错误收集器
 * @returns 规范化记录或 null
 */
function numberRecord(value: unknown, label: string, errors: string[]): Record<string, number> | null {
  if (!isRecord(value)) {
    errors.push(`${label} 必须为对象`);
    return null;
  }
  const output: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      errors.push(`${label}.${key} 必须为有限数字`);
      continue;
    }
    output[key] = entry;
  }
  return output;
}

/**
 * 从文本中提取 JSON 对象（允许模型包裹代码块）。
 *
 * @param content 模型输出
 * @returns 解析结果
 */
export function extractJsonObject(
  content: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  const trimmed = content.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return { ok: true, value: JSON.parse(candidate.slice(start, end + 1)) };
      } catch {
        return { ok: false, error: "JSON 解析失败" };
      }
    }
    return { ok: false, error: "JSON 解析失败" };
  }
}

/**
 * 校验 Agent 协议响应。
 *
 * @param content 模型输出文本
 * @returns 解析结果
 */
export function parseAgentProtocol(content: string): AgentProtocolParseResult {
  const extracted = extractJsonObject(content);
  if (!extracted.ok) {
    return { ok: false, errors: [`LLM_PARSE_FAILED: ${extracted.error}`] };
  }
  if (!isRecord(extracted.value)) {
    return { ok: false, errors: ["顶层必须为 JSON 对象"] };
  }
  const payload = extracted.value;
  const errors: string[] = [];
  for (const key of Object.keys(payload)) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      errors.push(`不允许的顶层字段：${key}`);
    }
  }
  const reply = payload["reply"];
  if (typeof reply !== "string" || reply.trim().length === 0 || reply.length > 4000) {
    errors.push("reply 必须为 1–4000 字符的字符串");
  }

  let goal: AgentProtocolGoal | null = null;
  const rawGoal = payload["goal"];
  if (rawGoal !== undefined && rawGoal !== null) {
    if (!isRecord(rawGoal)) {
      errors.push("goal 必须为对象");
    } else {
      for (const key of Object.keys(rawGoal)) {
        if (!["type", "target", "tolerance", "constraints", "measurable"].includes(key)) {
          errors.push(`goal 不允许的字段：${key}`);
        }
      }
      const type = rawGoal["type"];
      if (typeof type !== "string" || !(GOAL_TYPES as readonly string[]).includes(type)) {
        errors.push(`goal.type 非法：${String(type)}`);
      }
      const target = numberRecord(rawGoal["target"], "goal.target", errors);
      const tolerance = numberRecord(rawGoal["tolerance"] ?? {}, "goal.tolerance", errors);
      if (tolerance) {
        for (const [key, value] of Object.entries(tolerance)) {
          if (value < 0) {
            errors.push(`goal.tolerance.${key} 不得为负`);
          }
        }
      }
      const constraintsRaw = rawGoal["constraints"] ?? [];
      if (!Array.isArray(constraintsRaw)) {
        errors.push("goal.constraints 必须为数组");
      }
      const constraints: AgentConstraint[] = [];
      for (const entry of Array.isArray(constraintsRaw) ? constraintsRaw : []) {
        if (typeof entry !== "string" || !(CONSTRAINTS as readonly string[]).includes(entry)) {
          errors.push(`goal.constraints 含非法值：${String(entry)}`);
          continue;
        }
        constraints.push(entry as AgentConstraint);
      }
      const measurable = rawGoal["measurable"] !== false;
      if (type && target) {
        goal = {
          type: type as AgentGoalType,
          target,
          tolerance: tolerance ?? {},
          constraints:
            constraints.length > 0 ? constraints : ["no_clipping", "no_nan", "no_output_over_1", "param_range"],
          measurable,
        };
      }
    }
  }

  let plan: AgentProtocolResponse["plan"] = null;
  const rawPlan = payload["plan"];
  if (rawPlan !== undefined && rawPlan !== null) {
    if (!isRecord(rawPlan)) {
      errors.push("plan 必须为对象");
    } else {
      for (const key of Object.keys(rawPlan)) {
        if (!["mode", "steps"].includes(key)) {
          errors.push(`plan 不允许的字段：${key}`);
        }
      }
      const mode = rawPlan["mode"];
      if (typeof mode !== "string" || !(PLAN_MODES as readonly string[]).includes(mode)) {
        errors.push(`plan.mode 非法：${String(mode)}`);
      }
      const stepsRaw = rawPlan["steps"];
      if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
        errors.push("plan.steps 必须为非空数组");
      } else if (stepsRaw.length > MAX_PLAN_STEPS) {
        return { ok: false, errors: [...errors, `plan.steps 超过上限 ${MAX_PLAN_STEPS}`] };
      }
      const steps: AgentProtocolStep[] = [];
      const stepIds = new Set<string>();
      for (const [index, rawStep] of (Array.isArray(stepsRaw) ? stepsRaw : []).entries()) {
        if (!isRecord(rawStep)) {
          errors.push(`plan.steps[${index}] 必须为对象`);
          continue;
        }
        const tool = rawStep["tool"];
        if (typeof tool !== "string" || !TOOL_NAMES.includes(tool)) {
          errors.push(`plan.steps[${index}].tool 不在白名单：${String(tool)}`);
          continue;
        }
        const args = rawStep["args"];
        if (!isRecord(args)) {
          errors.push(`plan.steps[${index}].args 必须为对象`);
          continue;
        }
        const reason = rawStep["reason"];
        if (typeof reason !== "string" || reason.trim().length === 0) {
          errors.push(`plan.steps[${index}].reason 必须为非空字符串`);
        }
        const requiresApproval = rawStep["requiresApproval"] === true;
        const definition = getTool(tool);
        if (definition?.requiresApproval === true && !requiresApproval) {
          errors.push(`破坏性工具 ${tool} 必须 requiresApproval=true`);
        }
        // 补齐缺省 ID 后再查重，避免与模型指定的 ID 冲突。
        const rawId = rawStep["stepId"];
        const stepId = (typeof rawId === "string" && rawId.trim()) || `step-${index + 1}`;
        if (stepIds.has(stepId)) {
          errors.push(`plan.steps[${index}].stepId 重复：${stepId}`);
        }
        stepIds.add(stepId);
        steps.push({
          stepId,
          tool,
          args,
          reason: typeof reason === "string" ? reason : "",
          requiresApproval,
        });
      }
      if (typeof mode === "string" && (PLAN_MODES as readonly string[]).includes(mode)) {
        if (mode === "direct") {
          for (const step of steps) {
            if (getTool(step.tool)?.requiresApproval === true) {
              errors.push(`direct 计划不允许破坏性工具：${step.tool}`);
            }
          }
          if (!goal || !goal.measurable) {
            errors.push("direct 计划必须带可度量 goal");
          }
        }
        plan = { mode: mode as AgentPlanMode, steps };
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: { reply: typeof reply === "string" ? reply.trim() : "", goal, plan } };
}

/**
 * 将协议目标转换为宿主目标；缺失字段时使用安全默认。
 *
 * @param goal 协议目标
 * @param userText 用户原文
 * @returns 宿主目标
 */
export function protocolGoalToSpec(goal: AgentProtocolGoal, userText: string): AgentGoalSpec {
  return {
    type: goal.type,
    target: goal.target,
    tolerance: goal.tolerance,
    constraints: goal.constraints,
    priority: "primary",
    userText,
    measurable: goal.measurable,
  };
}
