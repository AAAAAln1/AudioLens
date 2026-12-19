/**
 * Agent LLM 计划请求：调用同源 Gateway、校验协议、必要时修复一次并记录遥测。
 *
 * 失败不抛出：返回 errorCode，由调用方降级到确定性模板并更新在线状态。
 */
import { AudioLensError } from "../core/errors";
import { APPLY_RULES } from "../core/agent/plan-preflight";
import { parseAgentProtocol, type AgentProtocolResponse } from "../core/agent/protocol";
import {
  createRequestId,
  requestAgentCompletion,
  type AgentGatewayConfig,
  type GatewayMessage,
} from "../core/llm/gateway";
import { fitMessages, safeText } from "./agent-context";
import type { LlmTelemetryEntry } from "../core/llm/telemetry";

/** LLM 请求结果。 */
export interface AgentLlmRequestResult {
  /** 校验通过的协议响应；失败时为 null。 */
  readonly response: AgentProtocolResponse | null;
  /** 错误码。 */
  readonly errorCode: string | null;
  /** 面向用户的错误说明。 */
  readonly errorMessage: string | null;
  /** 请求 ID。 */
  readonly requestId: string | null;
  /** 累计延迟毫秒。 */
  readonly latencyMs: number;
  /** 估算 token。 */
  readonly tokensEstimate: number;
  /** 是否使用过修复请求。 */
  readonly repaired: boolean;
}

/** LLM 请求依赖。 */
export interface AgentLlmDeps {
  readonly onProgress?: (stage: string, label: string, attempt: number) => void;
  /** Gateway 配置。 */
  readonly gateway: AgentGatewayConfig;
  /** fetch 注入。 */
  readonly fetchImpl?: typeof fetch;
  /** 遥测回调。 */
  readonly onTelemetry?: (entry: LlmTelemetryEntry) => void;
  /** ISO 时间。 */
  readonly now?: () => string;
}

/**
 * 记录一条遥测。
 *
 * @param deps 依赖
 * @param requestId 请求 ID
 * @param ok 是否成功
 * @param attempts 尝试次数
 * @param latencyMs 延迟
 * @param tokens 估算 token
 * @param errorCode 错误码
 */
function record(
  deps: AgentLlmDeps,
  requestId: string,
  ok: boolean,
  attempts: number,
  latencyMs: number,
  tokens: number,
  errorCode: string | null,
): void {
  deps.onTelemetry?.({
    requestId,
    timestamp: (deps.now ?? (() => new Date().toISOString()))(),
    ok,
    attempts,
    latencyMs,
    tokensEstimate: tokens,
    errorCode,
  });
}

/**
 * 构造修复消息。
 *
 * @param messages 原始消息
 * @param original 原始响应
 * @param errors 错误列表
 * @returns 消息
 */
function buildRepairMessages(
  messages: readonly GatewayMessage[],
  original: string,
  errors: readonly string[],
): GatewayMessage[] {
  return [
    ...messages,
    { role: "assistant", content: safeText(original).slice(0, 3800) },
    {
      role: "user",
      content: [
        "上一次响应不合法。请只输出修正后的 JSON 对象，不要输出解释或代码块。",
        ...(original.includes("apply_params") ? [APPLY_RULES] : []),
        "错误列表：",
        ...errors.slice(0, 5).map((error, index) => `${index + 1}. ${safeText(error).slice(0, 150)}`),
      ].join("\n"),
    },
  ];
}

/**
 * 请求一次 Agent 计划；非法输出最多修复一次。
 *
 * @param deps 依赖
 * @param messages 消息
 * @param signal 中止信号
 * @returns 结果
 */
export async function requestAgentPlan(
  deps: AgentLlmDeps,
  messages: readonly GatewayMessage[],
  signal?: AbortSignal,
): Promise<AgentLlmRequestResult> {
  if (!deps.gateway.enabled) {
    return {
      response: null,
      errorCode: "LLM_UNAVAILABLE",
      errorMessage: "LLM 未配置",
      requestId: null,
      latencyMs: 0,
      tokensEstimate: 0,
      repaired: false,
    };
  }
  const started = Date.now();
  let attempts = 0;
  let repaired = false;
  let compacted = false;
  let tokens = 0;
  let requestId: string | null = null;
  const finish = (response: AgentProtocolResponse | null, failure?: AudioLensError): AgentLlmRequestResult => {
    const latencyMs = Math.max(0, Date.now() - started);
    const errorCode = failure?.code ?? null;
    try {
      record(deps, requestId ?? "unknown", !!response, attempts, latencyMs, tokens, errorCode);
    } catch {
      // 遥测写入失败不改变本轮结果，也不触发网络重试。
    }
    return {
      response,
      errorCode,
      errorMessage: failure?.message ?? null,
      requestId,
      latencyMs,
      tokensEstimate: tokens,
      repaired,
    };
  };
  try {
    let current = fitMessages(messages);
    // 继续请求只允许两种原因，各至多一次。重试预算在整轮共享，不会因协议修复而翻倍。
    let retries = deps.gateway.maxRetries;
    for (;;) {
      requestId = createRequestId();
      let completion;
      try {
        completion = await requestAgentCompletion({ ...deps.gateway, maxRetries: retries }, current, {
          requestId,
          ...(signal ? { signal } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          onAttempt: () => {
            attempts++;
            const label = repaired ? "正在修复模型回复格式" : compacted ? "已精简上下文，等待回复" : "正在等待模型回复";
            deps.onProgress?.(repaired ? "repair" : "request", label, attempts);
          },
          onRetry: (_, delay) => {
            retries--;
            deps.onProgress?.("retry", `请求暂时失败，${delay / 1000} 秒后重试`, attempts + 1);
          },
        });
      } catch (failure) {
        const tail = repaired ? 3 : 1;
        if (
          !(failure instanceof AudioLensError) ||
          failure.details?.status !== 413 ||
          compacted ||
          current.length <= tail + 1
        )
          throw failure;
        current = [current[0]!, ...current.slice(-tail)];
        compacted = true;
        continue;
      }
      tokens += completion.tokensEstimate;
      deps.onProgress?.("proposing", "正在校验模型回复", attempts);
      if (signal?.aborted) throw new AudioLensError("LLM_ABORTED", "请求已取消");
      const parsed = parseAgentProtocol(completion.content);
      if (parsed.ok) return finish(parsed.value);
      if (repaired)
        return finish(
          null,
          new AudioLensError(
            "LLM_PARSE_FAILED",
            `模型输出两次均不合法：${parsed.errors.slice(0, 3).join("；").slice(0, 300)}`,
          ),
        );
      repaired = true;
      current = fitMessages(buildRepairMessages(current, completion.content, parsed.errors), true);
    }
  } catch (error) {
    return finish(
      null,
      error instanceof AudioLensError ? error : new AudioLensError("LLM_UNAVAILABLE", "LLM 请求失败"),
    );
  }
}
