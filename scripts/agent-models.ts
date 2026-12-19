import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseAgentProtocol } from "../src/core/agent/protocol";
import {
  MODEL_LIMITS,
  allowsEffort,
  completionUrl,
  isCustomModel,
  isLocalProvider,
  supportsEffort,
  type ModelCatalog,
  type ModelDraft,
} from "../src/core/llm/models";
import { OPENCODE_GO_URL, complete, customTarget, readProviderJson, type StoredModel } from "./agent-gateway";

export interface ModelStore {
  load(): Promise<string | undefined>;
  save(data: string): Promise<void>;
}

const presets = {
  "OpenCode Go": OPENCODE_GO_URL,
  OpenAI: "https://api.openai.com/v1",
  DeepSeek: "https://api.deepseek.com/v1",
  OpenRouter: "https://openrouter.ai/api/v1",
  Ollama: "http://127.0.0.1:11434/v1",
  "LM Studio": "http://127.0.0.1:1234/v1",
};
const fields = ["modelId", "name", "url", "fullUrl", "jsonMode", "effort", ...Object.keys(MODEL_LIMITS)];
const limit = 16384;

class ModelError extends Error {
  constructor(
    readonly status: number,
    code = "INVALID",
  ) {
    super(code);
  }
}

function check(condition: unknown, code?: string): asserts condition {
  if (!condition) throw new ModelError(400, code);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const sensitive = /[\p{Cc}]|oc_sk_|\bsk-[\w-]{12,}/iu;
const modelIdPattern = /^[^\s?#\\]{1,256}$/;

function connection(raw: Record<string, unknown>, key: unknown, previous?: StoredModel) {
  check(typeof raw.fullUrl === "boolean");
  check(typeof raw.url === "string" && raw.url.length <= 2048 && !/[\s?#\\]/.test(raw.url), "URL");
  check(!sensitive.test(raw.url), "PRIVATE");
  let address: URL;
  try {
    address = new URL(raw.url);
  } catch {
    throw new ModelError(400, "URL");
  }
  const local = isLocalProvider(address.hostname);
  check(
    !address.username &&
      !address.password &&
      (address.protocol === "https:" || (local && address.protocol === "http:")),
    "URL",
  );
  check(!(local && /^\/api\/agent(?:\/|$)/i.test(address.pathname)), "URL");
  check(key === undefined || typeof key === "string", "KEY");
  const target = completionUrl(raw.url, raw.fullUrl);
  let token = key?.trim() ?? "";
  // 查询和保存共用同一条密钥复用规则，地址变更时绝不静默转发旧密钥。
  if (!token && previous?.key) {
    check(completionUrl(previous.draft.url, previous.draft.fullUrl) === target, "NEW_KEY");
    token = previous.key;
  }
  check((local && !token) || /^[!-~]{1,4096}$/.test(token), "KEY");
  check(token.length < 6 || !raw.url.includes(token), "PRIVATE");
  return { url: raw.url, fullUrl: raw.fullUrl, target, token };
}

function validated(id: string, raw: unknown, key: unknown, previous?: StoredModel): StoredModel {
  check(isCustomModel(id) && record(raw) && Object.keys(raw).every((field) => fields.includes(field)));
  check(typeof raw.jsonMode === "boolean" && supportsEffort(id, raw.effort));
  const { url, fullUrl, token } = connection(raw, key, previous);
  check(typeof raw.modelId === "string" && modelIdPattern.test(raw.modelId), "MODEL");
  check(typeof raw.name === "string" && raw.name.trim() && raw.name.length <= 100, "NAME");
  check(!sensitive.test(raw.name + " " + raw.modelId), "PRIVATE");
  check(token.length < 6 || (!raw.name.includes(token) && !raw.modelId.includes(token)), "PRIVATE");
  const draft: ModelDraft = {
    name: raw.name.trim(),
    modelId: raw.modelId,
    url,
    fullUrl,
    jsonMode: raw.jsonMode,
    effort: raw.effort,
  };
  check(allowsEffort(draft, draft.effort));
  for (const field of Object.keys(MODEL_LIMITS) as Array<keyof typeof MODEL_LIMITS>) {
    const value = raw[field];
    if (value === undefined) continue;
    const { min, max, step } = MODEL_LIMITS[field];
    check(
      typeof value === "number" && value >= min && value <= max && (step !== 1 || Number.isInteger(value)),
      "RANGE",
    );
    draft[field] = value;
  }
  return { id, draft, key: token };
}

// 仅在用户点击获取时查询兼容的 /models，既不创建配置，也不触发补全请求。
async function fetchModelIds(
  body: Record<string, unknown>,
  send: typeof fetch,
  res: ServerResponse,
  previous?: StoredModel,
) {
  check(Object.keys(body).every((field) => ["action", "id", "url", "fullUrl", "key"].includes(field)));
  const { target, token } = connection(body, body.key, previous);
  check(/\/chat\/completions\/?$/.test(target), "NO_LIST");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 12000);
  res.once("close", () => abort.abort());
  try {
    const response = await send(target.replace(/\/chat\/completions\/?$/, "/models"), {
      method: "GET",
      redirect: "error",
      signal: abort.signal,
      headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403, 429].includes(response.status)) throw new ModelError(response.status, "UPSTREAM");
      throw new ModelError(422, "NO_LIST");
    }
    const data: unknown = (await readProviderJson(response, 4 * 1024 * 1024))?.data;
    const ids = new Set<string>();
    if (Array.isArray(data)) {
      for (const item of data) {
        const id: unknown = item?.id;
        if (
          typeof id === "string" &&
          modelIdPattern.test(id) &&
          !sensitive.test(id) &&
          !(token && id.includes(token))
        ) {
          ids.add(id);
        }
      }
    }
    if (!ids.size) throw new ModelError(422, "NO_LIST");
    return { ids: [...ids].sort() };
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError(abort.signal.aborted ? 504 : 502, "NO_LIST");
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(req: IncomingMessage) {
  if (req.method !== "POST") throw new ModelError(405);
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") throw new ModelError(415);
  if (Number(req.headers["content-length"]) > limit) throw new ModelError(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new ModelError(413);
    }
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  check(record(data));
  return data;
}

async function verify(model: StoredModel, send: typeof fetch, res: ServerResponse) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 60000);
  res.once("close", () => abort.abort());
  try {
    const result = await complete(
      send,
      customTarget(model, model.draft.effort),
      [
        { role: "system", content: '你是调音助手。请只返回一个 JSON 对象，格式为 {"reply":"连接成功"}。' },
        { role: "user", content: "测试连接" },
      ],
      abort.signal,
    );
    if (!result.content) throw new ModelError(result.status, result.code ?? "UPSTREAM");
    if (!parseAgentProtocol(result.content).ok) throw new ModelError(422, "PROTOCOL");
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError(abort.signal.aborted ? 504 : 502, "UPSTREAM");
  } finally {
    clearTimeout(timer);
  }
}

export async function createModelCatalog(store: ModelStore | null, send: typeof fetch = fetch) {
  let entries = new Map<string, StoredModel>();
  let loadFailed = false;
  let writing = false;
  try {
    const data = await store?.load();
    if (data !== undefined) {
      const rows: unknown = JSON.parse(data);
      check(Array.isArray(rows) && rows.length <= 64);
      for (const row of rows) {
        check(record(row) && typeof row.id === "string" && !entries.has(row.id));
        entries.set(row.id, validated(row.id, row.draft, row.key));
      }
    }
  } catch {
    entries.clear();
    loadFailed = true;
  }

  function snapshot(): Pick<ModelCatalog, "models" | "storage" | "presets"> {
    return {
      models: Array.from(entries.values(), ({ id, draft, key }) => ({ ...draft, id, hasKey: Boolean(key) })),
      storage: store ? "windows" : "session",
      presets,
    };
  }

  async function update(body: Record<string, unknown>, res: ServerResponse) {
    if (loadFailed) throw new ModelError(500, "LOAD");
    const { action, id, draft, key } = body;
    if (action === "list") {
      check(Object.keys(body).length === 1);
      return;
    }
    check(id === undefined || (typeof id === "string" && isCustomModel(id)));
    if (id !== undefined && !entries.has(id)) throw new ModelError(404, "MISSING");
    if (action === "discover") return fetchModelIds(body, send, res, id ? entries.get(id) : undefined);
    check(action === "delete" || action === "save" || action === "verifySave");
    const allowed = action === "delete" ? ["action", "id"] : ["action", "id", "draft", "key"];
    check(Object.keys(body).every((field) => allowed.includes(field)));
    if (writing) throw new ModelError(409, "BUSY");
    writing = true;
    try {
      const next = new Map(entries);
      if (action === "delete") {
        check(id);
        next.delete(id);
      } else {
        const uid = id ?? `custom:${randomUUID()}`;
        const model = validated(uid, draft, key, entries.get(uid));
        next.set(uid, model);
        if (next.size > 64) throw new ModelError(400, "LIMIT");
        if (action === "verifySave") await verify(model, send, res);
      }
      if (res.destroyed) return;
      // 加密文件写入成功后才对正在运行的网关发布新目录。
      if (store)
        await store.save(JSON.stringify([...next.values()])).catch(() => {
          throw new ModelError(500, "STORE");
        });
      entries = next;
    } finally {
      writing = false;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    try {
      const result = await update(await readBody(req), res);
      res.end(JSON.stringify(result ?? snapshot()));
    } catch (error) {
      if (res.destroyed) return;
      res.statusCode = error instanceof ModelError ? error.status : 400;
      res.end(JSON.stringify({ error: error instanceof ModelError ? error.message : "INVALID" }));
    }
  }
  return { handle, lookup: (id: string) => entries.get(id) };
}
