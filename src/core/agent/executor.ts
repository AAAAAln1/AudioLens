/**
 * 工具执行器（Phase 14）：白名单、Schema、确认令牌、失败上限与调用上限。
 */
import { AudioLensError } from "../errors";
import { validBudget } from "../llm/limits";
import type { AgentPlan, AgentToolContext, AgentToolMeta, AgentToolTrace } from "./types";
import { summarizeArgs, TOOL_NAMES, validateToolCall } from "./tools";

/** 执行选项。 */
export interface ExecuteOptions {
  /** 确认令牌注册表；令牌与工具参数绑定且一次性消费。 */
  readonly approvals?: ApprovalRegistry;
  /** 覆盖计划的工具调用预算。 */
  readonly maxToolCalls?: number;
  /** 执行权限模式；confirm 时 apply_params 也需要确认。 */
  readonly executionMode?: "auto" | "confirm";
}

/** 执行结果。 */
export interface ExecuteResult {
  /** 轨迹。 */
  readonly traces: readonly (AgentToolTrace & AgentToolMeta)[];
  /** 每步输出。 */
  readonly outputs: Readonly<Record<string, unknown>>;
}

/** 破坏性工具：必须人工确认。 */
const APPROVAL_TOOLS = new Set(["export_audio", "request_video_mux", "process_file", "write_output", "extract_audio"]);

/**
 * 判断工具是否需要确认。
 *
 * @param tool 工具名
 * @param mode 执行权限模式
 * @returns 是否需要确认
 */
function requiresApproval(tool: string, mode: "auto" | "confirm"): boolean {
  if (APPROVAL_TOOLS.has(tool)) {
    return true;
  }
  return tool === "apply_params" && mode === "confirm";
}

/**
 * 稳定序列化：键排序并排除令牌字段。
 *
 * @param value 任意值
 * @returns 稳定 JSON 文本
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => key !== "approvalToken")
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * 计算工具参数哈希（排除 approvalToken）。
 *
 * @param args 工具参数
 * @returns 8 位十六进制
 */
export function hashToolArgs(args: Readonly<Record<string, unknown>>): string {
  const text = stableStringify(args);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * 生成不可预测的一次性确认令牌。
 *
 * @param seed 可读前缀（不参与安全性）
 * @returns 令牌
 */
export function createApprovalToken(seed = "approval"): string {
  const prefix = seed.replace(/[^a-zA-Z0-9-]/g, "-");
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === "function") {
    return `${prefix}-${source.randomUUID()}`;
  }
  if (source && typeof source.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    source.getRandomValues(bytes);
    return `${prefix}-${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 确认令牌记录。 */
interface ApprovalGrant {
  /** 工具名。 */
  readonly tool: string;
  /** 参数哈希。 */
  readonly argsHash: string;
  /** 过期时间戳。 */
  readonly expiresAt: number;
  /** 是否已消费。 */
  used: boolean;
}

/**
 * 确认令牌注册表：绑定工具与参数，一次性消费。
 */
export class ApprovalRegistry {
  private readonly grants = new Map<string, ApprovalGrant>();

  /**
   * 签发令牌。
   *
   * @param tool 工具名
   * @param args 工具参数（不含 approvalToken）
   * @param ttlMs 有效期毫秒
   * @returns 令牌
   */
  issue(tool: string, args: Readonly<Record<string, unknown>>, ttlMs = 300000): string {
    const token = createApprovalToken(tool);
    this.grants.set(token, {
      tool,
      argsHash: hashToolArgs(args),
      expiresAt: Date.now() + Math.max(1, ttlMs),
      used: false,
    });
    return token;
  }

  /**
   * 消费令牌：校验工具、参数哈希、有效期与一次性。
   *
   * @param token 令牌
   * @param tool 工具名
   * @param args 工具参数（可包含 approvalToken）
   * @returns 是否有效
   */
  consume(token: string, tool: string, args: Readonly<Record<string, unknown>>): boolean {
    const grant = this.grants.get(token);
    if (!grant || grant.used || grant.tool !== tool || grant.expiresAt < Date.now()) {
      return false;
    }
    if (grant.argsHash !== hashToolArgs(args)) {
      return false;
    }
    grant.used = true;
    return true;
  }
}

/**
 * 执行计划。
 *
 * @param plan 计划
 * @param context 上下文
 * @param options 选项
 * @returns 执行结果
 * @throws AudioLensError 调用超限或连续失败
 */
export async function executePlan(
  plan: AgentPlan,
  context: AgentToolContext,
  options: ExecuteOptions = {},
): Promise<ExecuteResult> {
  const maxToolCalls = options.maxToolCalls ?? plan.maxToolCalls;
  if (!validBudget("maxToolCalls", maxToolCalls)) {
    throw new AudioLensError("AGENT_TURN_LIMIT", `工具调用预算无效：${maxToolCalls}`);
  }
  // 整单通过校验后才允许消费确认令牌或调用工具。
  if (plan.steps.length > maxToolCalls) {
    throw new AudioLensError("AGENT_TURN_LIMIT", `工具调用超过上限：${maxToolCalls}`);
  }
  const steps = plan.steps.map((step) => ({ ...step }));
  const stepIds = new Set<string>();
  for (const { stepId } of steps) {
    const id = stepId.trim();
    if (!id) throw new AudioLensError("AGENT_TOOL_FAILED", "stepId 不能为空");
    if (stepIds.has(id)) {
      throw new AudioLensError("AGENT_TOOL_FAILED", `stepId 重复：${id}`);
    }
    stepIds.add(id);
  }
  const traces: (AgentToolTrace & AgentToolMeta)[] = [];
  const outputs: Record<string, unknown> = Object.create(null);
  const failures = new Map<string, number>();
  for (const step of steps) {
    const started = performance.now();
    const argsSummary = summarizeArgs(step.args).slice(0, 120);
    const record = (resultSummary: string, errorCode: string | null) => {
      traces.push({
        stepId: step.stepId,
        tool: step.tool,
        durationMs: Math.round(performance.now() - started),
        argsSummary,
        resultSummary: resultSummary.slice(0, 160),
        ok: errorCode === null,
        errorCode,
      });
      if (!errorCode) failures.delete(step.tool);
      else if (errorCode !== "AGENT_APPROVAL_REQUIRED" && errorCode !== "AGENT_TOOL_NOT_ALLOWED") {
        const count = (failures.get(step.tool) ?? 0) + 1;
        failures.set(step.tool, count);
        if (count >= 2) {
          throw new AudioLensError("AGENT_TOOL_FAILED", `工具连续失败 2 次：${step.tool}`, { traces });
        }
      }
    };
    if (!TOOL_NAMES.includes(step.tool)) {
      record("工具不在白名单", "AGENT_TOOL_NOT_ALLOWED");
      continue;
    }
    const errors = validateToolCall(step.tool, step.args);
    if (errors.length > 0) {
      record(errors.join("；"), "AGENT_TOOL_FAILED");
      continue;
    }
    if (step.requiresApproval || requiresApproval(step.tool, options.executionMode ?? "auto")) {
      const token = step.args["approvalToken"];
      if (typeof token !== "string" || !options.approvals?.consume(token, step.tool, step.args)) {
        record("等待人工确认", "AGENT_APPROVAL_REQUIRED");
        continue;
      }
    }
    const implementation = context.implementations[step.tool];
    if (!implementation) {
      record("缺少工具实现", "AGENT_TOOL_FAILED");
      continue;
    }
    let output: unknown;
    try {
      output = await implementation(step.args);
    } catch (error) {
      if (error instanceof AudioLensError) record(error.message, error.code);
      else record("工具执行失败", "AGENT_TOOL_FAILED");
      continue;
    }
    // 兼容宿主和 PI 的显式失败结果，失败内容不得成为后续步骤的成功输出。
    const result = output && typeof output === "object" ? (output as Record<string, unknown>) : null;
    if (result && (result.ok === false || result.isError === true)) {
      const code =
        typeof result.errorCode === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(result.errorCode)
          ? result.errorCode
          : "AGENT_TOOL_FAILED";
      record(typeof result.resultSummary === "string" ? result.resultSummary : "工具返回失败", code);
      continue;
    }
    outputs[step.stepId] = output;
    record(typeof output === "string" ? output.slice(0, 80) : "完成", null);
  }
  return { traces, outputs };
}
