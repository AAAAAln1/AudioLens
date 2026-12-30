/**
 * vNext 模型传输：单次发送（重试、修复、413 精简与降级由调度器统一记账）。
 */
import type { ModelAttemptOptions, ModelAttemptResult, ModelTransport } from "../../core/agent/vnext/dispatch";
import { AudioLensError } from "../../core/errors";
import type { GatewayMessage } from "../../core/llm/gateway";
import { createRequestId, requestAgentCompletion, type AgentGatewayConfig } from "../../core/llm/gateway";
import { requestAgentStream } from "../../core/llm/stream-client";
import { estimateTokens, type LlmTelemetryEntry } from "../../core/llm/telemetry";

export interface ModelTransportDeps {
  readonly getGateway: () => AgentGatewayConfig | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly onTelemetry?: (entry: LlmTelemetryEntry) => void;
  readonly now?: () => string;
  /** 可选流式发送（P3 接入后由 gateway 流协议提供）。 */
  readonly sendStream?: (
    config: AgentGatewayConfig,
    messages: readonly GatewayMessage[],
    options: ModelAttemptOptions & { readonly requestId: string },
  ) => Promise<ModelAttemptResult>;
}

/**
 * 创建单次发送的模型传输。
 *
 * @param deps 依赖
 * @returns 传输
 */
export function createModelTransport(deps: ModelTransportDeps): ModelTransport {
  const telemetry = (
    requestId: string,
    ok: boolean,
    latencyMs: number,
    tokens: number,
    errorCode: string | null,
  ): void => {
    try {
      deps.onTelemetry?.({
        requestId,
        timestamp: (deps.now ?? (() => new Date().toISOString()))(),
        ok,
        attempts: 1,
        latencyMs,
        tokensEstimate: tokens,
        errorCode,
      });
    } catch {
      // 遥测失败不影响请求。
    }
  };
  return {
    get configured() {
      return Boolean(deps.getGateway()?.enabled);
    },
    async send(messages, options) {
      const gateway = deps.getGateway();
      if (!gateway?.enabled) {
        return { kind: "error", code: "LLM_UNAVAILABLE", retryable: false };
      }
      const requestId = options.requestId || createRequestId();
      const inputTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
      const singleAttempt: AgentGatewayConfig = { ...gateway, maxRetries: 0 };
      if (options.stream && deps.sendStream) {
        return deps.sendStream(singleAttempt, messages, { ...options, requestId });
      }
      const started = Date.now();
      try {
        const completion = options.stream
          ? await requestAgentStream(singleAttempt, messages, {
              requestId,
              signal: options.signal,
              ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
              onDelta: options.onDelta,
              onPhase: options.onPhase,
            })
          : await requestAgentCompletion(singleAttempt, messages, {
              requestId,
              signal: options.signal,
              ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
              retryDelayMs: 0,
              sleep: async () => undefined,
            });
        if (options.signal.aborted) return { kind: "aborted" };
        if (!options.stream) options.onPhase("full");
        telemetry(requestId, true, completion.latencyMs, completion.tokensEstimate, null);
        return { kind: "ok", content: completion.content, requestId };
      } catch (error) {
        if (options.signal.aborted) return { kind: "aborted" };
        if (error instanceof AudioLensError) {
          if (error.code === "LLM_ABORTED") return { kind: "aborted" };
          const status = typeof error.details?.status === "number" ? error.details.status : undefined;
          telemetry(requestId, false, Math.max(0, Date.now() - started), inputTokens + estimateTokens(""), error.code);
          if (error.code === "LLM_STREAM_UNSUPPORTED") {
            return {
              kind: "error",
              code: error.code,
              refusedStream: true,
              retryable: false,
              ...(status !== undefined ? { status } : {}),
            };
          }
          const visibleBody = error.details?.visibleBody === true;
          return {
            kind: "error",
            code: error.code,
            ...(status !== undefined ? { status } : {}),
            ...(visibleBody ? { visibleBody: true } : {}),
            ...(visibleBody || error.code === "LLM_RESPONSE_INVALID" ? { retryable: false } : {}),
          };
        }
        telemetry(requestId, false, Math.max(0, Date.now() - started), inputTokens, "LLM_UNAVAILABLE");
        return { kind: "error", code: "LLM_UNAVAILABLE" };
      }
    },
  };
}
