/**
 * 破坏性操作审批：一次性令牌、参数绑定、TTL 与消费语义。
 *
 * 令牌优先使用 crypto.randomUUID；缺失时回退到高熵随机串（仅测试环境）。
 */
import { getTool } from "../core/agent/tools";
import { AudioLensError } from "../core/errors";
import type { AgentToolMeta, AgentToolTrace } from "../core/agent/types";

/** 审批 TTL 毫秒（5 分钟）。 */
export const APPROVAL_TTL_MS = 5 * 60 * 1000;

/** 审批请求。 */
export interface AgentApprovalRequest {
  readonly stepId?: string;
  /** 一次性令牌。 */
  readonly token: string;
  /** 工具名。 */
  readonly tool: string;
  /** 绑定参数。 */
  readonly args: Readonly<Record<string, unknown>>;
  /** 参数哈希（绑定校验）。 */
  readonly argsHash: string;
  /** 变更摘要。 */
  readonly summary: string;
  /** 请求时间 ISO。 */
  readonly requestedAt: string;
  /** 过期时间毫秒时间戳。 */
  readonly expiresAt: number;
  /** 是否已消费。 */
  readonly consumed: boolean;
  /** 决策结果；未决为 null。 */
  readonly decision: "approved" | "rejected" | null;
}

/**
 * 稳定序列化参数并计算简单哈希（仅用于绑定校验，不用于安全加密）。
 *
 * @param args 参数
 * @returns 哈希
 */
export function hashArgs(args: Readonly<Record<string, unknown>>): string {
  const stable = (value: unknown): string => {
    if (Array.isArray(value)) {
      return `[${value.map(stable).join(",")}]`;
    }
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${key}:${stable(record[key])}`)
        .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
  };
  const text = stable(args);
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 33) ^ text.charCodeAt(index);
  }
  return (hash >>> 0).toString(16);
}

/**
 * 生成一次性令牌。
 *
 * @param injected 测试注入
 * @returns 令牌
 */
export function createApprovalToken(injected?: () => string): string {
  if (injected) {
    return injected();
  }
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  return `tok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * 构造审批请求。
 *
 * @param tool 工具名
 * @param args 参数
 * @param summary 摘要
 * @param nowMs 当前毫秒
 * @param token 令牌
 * @param ttlMs TTL
 * @returns 审批请求
 */
export function createApprovalRequest(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  summary: string,
  nowMs: number,
  token: string,
  ttlMs = APPROVAL_TTL_MS,
): AgentApprovalRequest {
  return {
    token,
    tool,
    args,
    argsHash: hashArgs(args),
    summary,
    requestedAt: new Date(nowMs).toISOString(),
    expiresAt: nowMs + ttlMs,
    consumed: false,
    decision: null,
  };
}

/**
 * 判断审批是否仍可执行。
 *
 * @param request 审批
 * @param nowMs 当前毫秒
 * @returns 是否有效
 */
export function isApprovalActive(request: AgentApprovalRequest, nowMs: number): boolean {
  return !request.consumed && request.decision === null && nowMs <= request.expiresAt;
}

/** 仅由已消费一次性确认的调用方执行。宿主只能确认下载请求已发出。 */
export async function executeApprovedTool(
  request: AgentApprovalRequest,
  exportAudio?: () => void | Promise<void>,
): Promise<AgentToolTrace & AgentToolMeta> {
  const start = performance.now();
  const trace = () => ({
    tool: request.tool,
    stepId: request.stepId ?? request.tool,
    durationMs: Math.round(performance.now() - start),
    argsSummary: request.summary,
  });
  try {
    if (request.tool !== "export_audio") throw new AudioLensError("AGENT_TOOL_FAILED", "宿主未接入该工具");
    if (!exportAudio) throw new AudioLensError("AGENT_TOOL_FAILED", "宿主未接入导出实现");
    await exportAudio();
    return { ...trace(), ok: true, resultSummary: "已发起 WAV 下载", errorCode: null };
  } catch (error) {
    return {
      ...trace(),
      ok: false,
      resultSummary: error instanceof AudioLensError ? error.message : "导出失败，请检查当前处理结果和下载设置",
      errorCode: error instanceof AudioLensError ? error.code : "AGENT_TOOL_FAILED",
    };
  }
}

/**
 * 生成破坏性操作的中文摘要。
 *
 * @param tool 工具名
 * @param args 参数
 * @returns 摘要
 */
export function describeDestructive(tool: string, args: Readonly<Record<string, unknown>>): string {
  const definition = getTool(tool);
  const label = definition?.description ?? tool;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (key === "approvalToken") {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${String(value)}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}=[${value.length}]`);
    } else {
      parts.push(`${key}={…}`);
    }
  }
  return `${label}${parts.length > 0 ? `（${parts.join("，")}）` : ""}`;
}
