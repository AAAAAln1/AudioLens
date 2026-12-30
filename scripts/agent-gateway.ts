import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readLimitedJson, withAbort } from "../src/core/agent/sse";
import { checkedContent } from "../src/core/agent/redact";
import { hasDuplicateKeys } from "../src/core/agent/stream-json";
import {
  allowsEffort,
  completionUrl,
  isCustomModel,
  isOpenCodeGoTarget,
  type ModelDraft,
  type ReasoningEffort,
} from "../src/core/llm/models";
import { forwardStream, primaryChoice } from "./agent-gateway-stream";

export const OPENCODE_GO_URL = "https://opencode.ai/inference/go/openai/v1";
const maxBytes = 65536;
const maxTimeoutMs = 600000;
type Message = { role: string; content: string };
interface CompletionResult {
  status: number;
  content: string | null;
  code?: "TRUNCATED" | "STREAM_UNSUPPORTED";
}
function fail(res: ServerResponse, status: number, code?: CompletionResult["code"]) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: `AGENT_GATEWAY_${status}`, code }));
}

export function validMessages(input: unknown): input is Message[] {
  return (
    Array.isArray(input) &&
    input.length >= 2 &&
    input.length <= 16 &&
    input.length % 2 === 0 &&
    input.every(
      (m, index) =>
        m?.role === (index === 0 ? "system" : index % 2 === 1 ? "user" : "assistant") &&
        typeof m.content === "string" &&
        m.content.trim().length > 0,
    )
  );
}

export async function readProviderJson(response: Response, byteLimit: number, signal = new AbortController().signal) {
  try {
    return await readLimitedJson(response, byteLimit, signal);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

async function upstreamError(response: Response, signal: AbortSignal, stream: boolean): Promise<CompletionResult> {
  const { status } = response;
  if (status === 400 || status === 422 || (stream && [406, 415, 501].includes(status))) {
    // 只识别结构化拒绝，绝不按错误文案自动重发。
    const issue = await readProviderJson(response, maxBytes, signal).catch(() => null);
    signal.throwIfAborted();
    const error = issue?.error;
    const codes = [error?.code, error?.type, issue?.code];
    if (codes.includes("context_length_exceeded")) return { status: 413, content: null };
    if (
      stream &&
      codes.some(
        (code) =>
          typeof code === "string" &&
          (/^(?:stream(?:ing)?_(?:unsupported|not_supported)|unsupported_stream(?:ing)?)$/i.test(code) ||
            (error?.param === "stream" &&
              /^(?:unsupported_parameter|unsupported_value|unknown_parameter|not_supported)$/.test(code))),
      )
    )
      return { status, content: null, code: "STREAM_UNSUPPORTED" };
  } else void response.body?.cancel().catch(() => undefined);
  return {
    status: (stream && status >= 400) || [400, 401, 403, 404, 413, 422, 429].includes(status) ? status : 502,
    content: null,
  };
}

export interface StoredModel {
  id: string;
  draft: ModelDraft;
  key: string;
}
interface Upstream {
  url: string;
  key: string;
  session?: string;
  body: Record<string, unknown>;
}

// 仅对 Go 官方端点的 DeepSeek 模型应用专用思考参数。
export function customTarget({ draft, key }: StoredModel, effort: ReasoningEffort, session?: string): Upstream {
  const url = completionUrl(draft.url, draft.fullUrl);
  const go = isOpenCodeGoTarget(url);
  const deepseek = go && draft.modelId.startsWith("deepseek-");
  const thinking = effort !== "off";
  const budget = !thinking ? 2048 : effort === "max" ? 8192 : 4096;
  return {
    url,
    key,
    ...(go ? { session: session ?? randomUUID() } : {}),
    body: {
      model: draft.modelId,
      max_tokens: draft.maxTokens ?? (deepseek ? budget : undefined),
      temperature: draft.temperature ?? (deepseek && !thinking ? 0 : undefined),
      top_p: draft.topP,
      top_k: draft.topK,
      ...(draft.jsonMode ? { response_format: { type: "json_object" } } : {}),
      ...(deepseek ? { thinking: { type: thinking ? "enabled" : "disabled" } } : {}),
      ...(thinking ? { reasoning_effort: effort } : {}),
    },
  };
}

async function exchange(
  send: typeof fetch,
  target: Upstream,
  messages: Message[],
  signal: AbortSignal,
  streamRes?: ServerResponse,
): Promise<CompletionResult | undefined> {
  const { url, key, session, body } = target;
  const result = await withAbort(signal, () =>
    send(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "AudioLens/1.0",
        ...(streamRes ? { Accept: "text/event-stream" } : {}),
        ...(session ? { "x-opencode-session": session } : {}),
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ ...body, messages, ...(streamRes ? { stream: true } : {}) }),
    }),
  );
  signal.throwIfAborted();
  if (!result.ok) return upstreamError(result, signal, Boolean(streamRes));
  if (
    streamRes &&
    result.body &&
    result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream"
  ) {
    await forwardStream(result.body, streamRes, signal, key);
    return;
  }
  // 上游忽略 stream 时复用本次响应，不增加请求次数。
  const choice = primaryChoice(await readProviderJson(result, maxBytes * 2, signal));
  if (choice?.finish_reason === "length") return { status: 422, code: "TRUNCATED", content: null };
  const message = choice?.message as Record<string, unknown> | undefined;
  const raw = message?.content;
  if (
    (choice?.finish_reason !== undefined && choice.finish_reason !== "stop") ||
    message?.refusal ||
    message?.tool_calls ||
    message?.function_call ||
    (message?.role !== undefined && message.role !== "assistant") ||
    typeof raw !== "string" ||
    (key && raw.includes(key))
  )
    return { status: 502, content: null };
  const content = checkedContent(raw, key, false);
  return { status: content ? 200 : 502, content };
}

export async function complete(
  send: typeof fetch,
  target: Upstream,
  messages: Message[],
  signal: AbortSignal,
): Promise<CompletionResult> {
  return (await exchange(send, target, messages, signal))!;
}

export function createAgentGateway(
  origin: string,
  lookup: (id: string) => StoredModel | undefined,
  send: typeof fetch = fetch,
  timeoutMs = 60000,
  slots = { active: 0 },
) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) throw new RangeError("timeoutMs");
  const session = randomUUID();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") return fail(res, 405);
    if (req.headers.origin !== origin || `http://${req.headers.host}` !== origin) return fail(res, 403);
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return fail(res, 415);
    if (slots.active >= 2) return fail(res, 429);
    if (Number(req.headers["content-length"]) > maxBytes) return fail(res, 413);
    slots.active++;
    const abort = new AbortController();
    const stop = () => abort.abort();
    res.once("close", stop);
    let timer = setTimeout(() => {
      stop();
      if (!req.complete && !res.headersSent && !res.destroyed) {
        res.setHeader("Connection", "close");
        res.once("finish", () => req.destroy());
        fail(res, 408);
      }
    }, timeoutMs);
    let upstream = false;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) return fail(res, 413);
        chunks.push(chunk);
      }
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      const payload = JSON.parse(raw);
      const selected = payload?.model;
      if (!isCustomModel(selected) || hasDuplicateKeys(raw)) return fail(res, 400);
      const custom = lookup(selected);
      if (!custom || custom.id !== selected) return fail(res, 400);
      const {
        timeoutMs: requested,
        reasoningEffort: effort = custom.draft.effort,
        stream = false,
        messages: input,
      } = payload;
      if (requested !== undefined && (!Number.isInteger(requested) || requested < 1000 || requested > maxTimeoutMs))
        return fail(res, 400);
      if (typeof stream !== "boolean" || !allowsEffort(custom.draft, effort) || !validMessages(input))
        return fail(res, 400);
      const messages = input.map(({ role, content }) => ({ role, content }));
      if (
        messages.some(
          ({ content }) =>
            /oc_sk_[\w-]+|\bsk-[\w-]{6,}|Bearer\s+\S+|(?:api[_-]?key|token)["']?\s*[:=]\s*\S+|data:audio|blob:https?:|[a-z]:\\|\/(?:home|Users|mnt|tmp)\/|["'](?:reasoning_content|deviceName|approvalToken|pcm)["']\s*:/i.test(
              content,
            ) ||
            (custom.key && content.includes(custom.key)),
        )
      )
        return fail(res, 400);
      // 未声明 Accept 的旧 HTTP 调用保留原整包语义。显式协商不匹配时拒绝。
      const accept = req.headers.accept;
      const sse = stream && accept !== undefined;
      if (sse && !accept.split(",").some((part) => part.split(";")[0]?.trim().toLowerCase() === "text/event-stream"))
        return fail(res, 406, "STREAM_UNSUPPORTED");
      if (abort.signal.aborted) return;
      upstream = true;
      clearTimeout(timer);
      timer = setTimeout(stop, requested ?? timeoutMs);
      const result = await exchange(
        send,
        customTarget(custom, effort, session),
        messages,
        abort.signal,
        sse ? res : undefined,
      );
      if (!result || res.destroyed) return;
      if (!result.content) return fail(res, result.status, result.code);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({ model: selected, choices: [{ message: { role: "assistant", content: result.content } }] }),
      );
    } catch {
      if (!res.destroyed && !res.headersSent) fail(res, abort.signal.aborted ? 504 : upstream ? 502 : 400);
    } finally {
      clearTimeout(timer);
      res.off("close", stop);
      slots.active--;
    }
  };
  return { handle };
}
