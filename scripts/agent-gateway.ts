import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  allowsEffort,
  completionUrl,
  isCustomModel,
  isOpenCodeGoTarget,
  type ModelDraft,
  type ReasoningEffort,
} from "../src/core/llm/models";
export const OPENCODE_GO_URL = "https://opencode.ai/inference/go/openai/v1";
const maxBytes = 65536;
const maxTimeoutMs = 600000;

function fail(res: ServerResponse, status: number, code?: "TRUNCATED") {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: `AGENT_GATEWAY_${status}`, code }));
}

function validMessages(input: unknown): input is { role: string; content: string }[] {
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

export async function readProviderJson(response: Response, byteLimit: number) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > byteLimit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

interface CompletionResult {
  status: number;
  content: string | null;
  code?: "TRUNCATED";
}

async function upstreamStatus(response: Response, signal: AbortSignal) {
  const { status } = response;
  if (status === 400 || status === 422) {
    // 只识别结构化错误标识，正文和上游错误信息均不回传。
    try {
      const error = (await readProviderJson(response, maxBytes))?.error;
      if (error?.code === "context_length_exceeded" || error?.type === "context_length_exceeded") return 413;
    } catch {
      signal.throwIfAborted();
    }
  } else {
    await response.body?.cancel();
  }
  return [400, 401, 403, 404, 413, 422, 429].includes(status) ? status : 502;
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

// 仅对 Go 官方端点的 DeepSeek 模型应用专用思考参数，其他同名模型沿用兼容协议。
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

export async function complete(
  send: typeof fetch,
  target: Upstream,
  messages: { role: string; content: string }[],
  signal: AbortSignal,
): Promise<CompletionResult> {
  const { url, key, session, body } = target;
  const result = await send(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "AudioLens/1.0",
      ...(session ? { "x-opencode-session": session } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    signal,
    body: JSON.stringify({ ...body, messages }),
  });
  if (!result.ok) return { status: await upstreamStatus(result, signal), content: null };
  const choice = (await readProviderJson(result, maxBytes * 2))?.choices?.[0];
  if (choice?.finish_reason === "length") return { status: 422, code: "TRUNCATED", content: null };
  const content = choice?.message?.content;
  if (typeof content !== "string" || !content.trim() || content.length > 20000 || (key && content.includes(key)))
    return { status: 502, content: null };
  return { status: 200, content };
}

/** 仅代理本机同源请求，每次按目录 ID 解析最新的模型配置。 */
export function createAgentGateway(
  origin: string,
  lookup: (id: string) => StoredModel | undefined,
  send: typeof fetch = fetch,
  timeoutMs = 60000,
) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) throw new RangeError("timeoutMs");
  const session = randomUUID();
  let active = 0;
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") return fail(res, 405);
    if (req.headers.origin !== origin || `http://${req.headers.host}` !== origin) return fail(res, 403);
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return fail(res, 415);
    if (active >= 2) return fail(res, 429);
    if (Number(req.headers["content-length"]) > maxBytes) return fail(res, 413);
    active++;
    const abort = new AbortController();
    let timer = setTimeout(() => {
      abort.abort();
      if (!req.complete && !res.headersSent && !res.destroyed) {
        res.setHeader("Connection", "close");
        res.once("finish", () => req.destroy());
        fail(res, 408);
      }
    }, timeoutMs);
    res.on("close", () => abort.abort());
    let upstream = false;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) return fail(res, 413);
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const selected = payload?.model;
      if (typeof selected !== "string" || !isCustomModel(selected)) return fail(res, 400);
      const custom = lookup(selected);
      if (!custom || custom.id !== selected) return fail(res, 400);
      const effort = payload.reasoningEffort === undefined ? custom.draft.effort : payload.reasoningEffort;
      const requested = payload.timeoutMs;
      if (requested !== undefined && (!Number.isInteger(requested) || requested < 1000 || requested > maxTimeoutMs))
        return fail(res, 400);
      if (!allowsEffort(custom.draft, effort) || !validMessages(payload?.messages)) return fail(res, 400);
      const messages = payload.messages.map(({ role, content }: { role: string; content: string }) => ({
        role,
        content,
      }));
      if (abort.signal.aborted) return;
      if (
        messages.some(
          ({ content }: { content: string }) =>
            /oc_sk_[\w-]+|\bsk-[\w-]{12,}/.test(content) || (custom.key && content.includes(custom.key)),
        )
      )
        return fail(res, 400);
      upstream = true;
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(), requested ?? timeoutMs);
      const target = customTarget(custom, effort, session);
      const { content, status, code } = await complete(send, target, messages, abort.signal);
      if (!content) return fail(res, status, code);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ model: selected, choices: [{ message: { role: "assistant", content } }] }));
    } catch {
      if (!res.destroyed && !res.headersSent) fail(res, abort.signal.aborted ? 504 : upstream ? 502 : 400);
    } finally {
      clearTimeout(timer);
      active--;
    }
  };
  return { handle };
}
