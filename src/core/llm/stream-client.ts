import { AudioLensError } from "../errors";
import { checkedContent, sanitizeText } from "../agent/redact";
import { readEvents, readLimitedJson, STREAM_ERRORS, withAbort } from "../agent/sse";
import { hasDuplicateKeys } from "../agent/stream-json";
import { isCustomModel } from "./models";
import { estimateTokens } from "./telemetry";
import {
  createRequestId,
  extractContent,
  isSameOriginEndpoint,
  type GatewayCallOptions,
  type GatewayCompletion,
  type GatewayMessage,
  type AgentGatewayConfig,
} from "./gateway";

export interface GatewayStreamCompletion extends GatewayCompletion {
  readonly fullReply: boolean;
  readonly visibleBody: boolean;
}

/** 只接受同源网关的四类封闭事件，供应商的 [DONE] 不属于下行协议。 */
async function receive(response: Response, signal: AbortSignal, options: GatewayCallOptions, localId: string) {
  let id = response.headers.get("x-request-id");
  let seq = 1;
  let draft = "";
  let final: string | null = null;
  let thinking = false;
  function invalid(code = "STREAM_INVALID"): never {
    throw new AudioLensError("LLM_RESPONSE_INVALID", "流式回复中断或格式非法", {
      requestId: localId,
      status: response.status,
      visibleBody: !!draft,
      streamCode: code,
    });
  }
  if (!response.body) invalid();
  for await (const { event, data } of readEvents(response.body, signal)) {
    if (final !== null || event || hasDuplicateKeys(data)) invalid();
    const frame = JSON.parse(data);
    if (!frame || typeof frame.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(frame.id)) invalid();
    id ??= frame.id;
    if (id !== frame.id || frame.seq !== seq++ || Object.keys(frame).length !== 4) invalid();
    switch (frame.kind) {
      case "phase": {
        if (draft || (frame.stage !== "request" && frame.stage !== "reasoning")) invalid();
        if (thinking && frame.stage === "reasoning") invalid();
        thinking = frame.stage === "reasoning";
        options.onPhase?.(frame.stage);
        break;
      }
      case "reply.delta": {
        const text = frame.text;
        if (
          typeof text !== "string" ||
          !text ||
          draft.length + text.length > 20000 ||
          /[\ud800-\udfff]/u.test(text) ||
          sanitizeText(text) !== text
        )
          invalid();
        draft += text;
        options.onDelta?.(text);
        break;
      }
      case "final": {
        const content = checkedContent(frame.content);
        if (!content || content !== frame.content) invalid();
        const { reply, plan } = JSON.parse(content);
        if (reply === undefined ? draft || !plan : typeof reply !== "string" || !reply.startsWith(draft)) invalid();
        final = content;
        break;
      }
      case "error":
        invalid(STREAM_ERRORS.has(frame.code) ? frame.code : "STREAM_INVALID");
      default:
        invalid();
    }
  }
  // 读至 EOF 才能发现跨包的第二个终帧。
  if (!final || !id) invalid("STREAM_INCOMPLETE");
  return { content: final, requestId: id };
}

/** 每次只发送一个请求，整包降级交由调度器扣减预算。 */
export async function requestAgentStream(
  config: AgentGatewayConfig,
  messages: readonly GatewayMessage[],
  options: GatewayCallOptions = {},
): Promise<GatewayStreamCompletion> {
  const requestId = options.requestId ?? createRequestId();
  const aborted = () => new AudioLensError("LLM_ABORTED", "LLM 请求已取消", { requestId });
  if (options.signal?.aborted) throw aborted();
  if (!config.enabled || !isSameOriginEndpoint(config.endpoint) || !isCustomModel(config.model))
    throw new AudioLensError("LLM_UNAVAILABLE", "LLM 未配置或端点、模型无效", { requestId });
  const now = options.now ?? Date.now;
  const start = now();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, config.timeoutMs);
  let visibleBody = false;
  let status: number | undefined;
  try {
    options.onAttempt?.(1);
    const response = await withAbort(signal, () =>
      (options.fetchImpl ?? fetch)(config.endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          model: config.model,
          reasoningEffort: config.reasoningEffort,
          timeoutMs: config.timeoutMs,
          messages,
          stream: true,
        }),
      }),
    );
    status = response.status;
    if (!response.ok) {
      if ([400, 406, 415, 422, 501].includes(status)) {
        const issue = await readLimitedJson(response, 65536, signal).catch(() => null);
        if (issue?.code === "STREAM_UNSUPPORTED")
          throw new AudioLensError("LLM_STREAM_UNSUPPORTED", "网关不支持流式请求", { requestId, status });
        if (issue?.code === "TRUNCATED")
          throw new AudioLensError("LLM_RESPONSE_INVALID", "模型回复被截断", { requestId, status });
      } else void response.body?.cancel().catch(() => undefined);
      throw new AudioLensError("LLM_UNAVAILABLE", `LLM 请求失败（HTTP ${status}）`, { requestId, status });
    }
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const fullReply = type !== "text/event-stream";
    let result;
    if (fullReply) {
      // 旧同源服务和旧测试可能省略 application/json，合法 JSON 仍按整包回复兼容。
      const content = checkedContent(extractContent(await readLimitedJson(response, 128 * 1024, signal)), "", false);
      if (!content) throw new AudioLensError("LLM_RESPONSE_INVALID", "模型回复无效", { requestId, status });
      result = { content, requestId };
      if (!signal.aborted) options.onPhase?.("full");
    } else {
      result = await receive(
        response,
        signal,
        {
          ...options,
          onDelta(text) {
            visibleBody = true;
            options.onDelta?.(text);
          },
        },
        requestId,
      );
    }
    if (signal.aborted) throw aborted();
    return {
      ...result,
      fullReply,
      visibleBody,
      attempts: 1,
      latencyMs: Math.max(0, now() - start),
      tokensEstimate: messages.reduce((sum, m) => sum + estimateTokens(m.content), estimateTokens(result.content)),
    };
  } catch (error) {
    if (options.signal?.aborted) throw aborted();
    if (signal.aborted) throw new AudioLensError("LLM_UNAVAILABLE", "LLM 请求超时", { requestId, status, visibleBody });
    if (error instanceof AudioLensError) throw error;
    throw new AudioLensError(status === undefined ? "LLM_UNAVAILABLE" : "LLM_RESPONSE_INVALID", "模型请求中断", {
      requestId,
      status,
      visibleBody,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
  }
}

export type { GatewayCompletion };
