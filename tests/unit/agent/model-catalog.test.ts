import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, preview, type InlineConfig } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import { localAgentPlugin, windowsKeyStore } from "../../../scripts/agent-local";
import type { ModelStore } from "../../../scripts/agent-models";
import { allowsEffort, isCustomModel, type ModelCatalog, type ModelDraft } from "../../../src/core/llm/models";

const FLASH = "deepseek-v4.1-flash";
const route = "/api/agent/models";
const goKey = "oc_sk_FAKE_catalog_go";
const keyA = "sk-FAKE-catalog-alpha";
const keyB = "sk-FAKE-catalog-bravo";
const draft: ModelDraft = {
  name: "同名模型",
  modelId: FLASH,
  url: "https://alpha.invalid/v1",
  fullUrl: false,
  effort: "off",
  jsonMode: true,
};
const other = { ...draft, url: "https://bravo.invalid/custom/completions", fullUrl: true };
const advanced: ModelDraft = {
  ...other,
  modelId: "vendor/custom-model",
  effort: "medium",
  maxTokens: 4096,
  temperature: 0,
  topP: 0.85,
  topK: 32,
};
const advancedBody = {
  model: advanced.modelId,
  reasoning_effort: "medium",
  response_format: { type: "json_object" },
  max_tokens: 4096,
  temperature: 0,
  top_p: 0.85,
  top_k: 32,
};
const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function expectRedacted(text: string) {
  for (const key of [keyA, keyB, goKey]) expect(text).not.toContain(key);
}

function completion(content = JSON.stringify({ reply: "连接成功" })) {
  return Response.json({ choices: [{ message: { content } }] });
}

function memoryStore() {
  // 每次读写都复制快照，防止共享对象引用掩盖未提交的修改。
  let snapshot: string | undefined;
  return {
    load: vi.fn(async () => (snapshot === undefined ? undefined : JSON.parse(snapshot))),
    save: vi.fn(async (value: unknown) => {
      snapshot = JSON.stringify(value);
    }),
  };
}

async function start(mode: "dev" | "preview" | "dedicated" = "dev", modelStore: ModelStore | null = null) {
  const root = await mkdtemp(join(tmpdir(), "audiolens-catalog-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const dedicated = { origin: "", html: "<html><head></head><body>AudioLens</body></html>" };
  await writeFile(join(root, "index.html"), dedicated.html);
  const send = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: "模拟回复" } }] }));
  const options = {
    send,
    modelStore,
    ...(mode === "dedicated" ? { dedicated } : {}),
  };
  const listen = { host: "127.0.0.1", port: 0, cors: false };
  const config: InlineConfig = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "silent",
    server: listen,
    preview: listen,
    build: { outDir: root },
    plugins: [localAgentPlugin(options)],
  };
  const server = mode === "dev" ? await (await createServer(config)).listen() : await preview(config);
  const http = server.httpServer!;
  async function close() {
    if (!http.listening) return;
    if ("closeAllConnections" in http) http.closeAllConnections();
    if ("close" in server) await server.close();
    else await new Promise<void>((resolve) => http.close(() => resolve()));
  }
  cleanup.push(close);
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("缺少回环端口");
  const origin = `http://127.0.0.1:${address.port}`;
  dedicated.origin = origin;

  async function request(body: unknown, status = 200, path = route, init: RequestInit = {}) {
    const response = await fetch(origin + path, {
      method: "POST",
      body: JSON.stringify(body),
      ...init,
      headers: { origin, "Content-Type": "application/json", ...init.headers },
    });
    const text = await response.text();
    expectRedacted(text);
    expect(response.status, `${init.method ?? "POST"} ${path}`).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("application/json");
    return JSON.parse(text);
  }

  async function catalog(body: unknown): Promise<Pick<ModelCatalog, "models" | "storage" | "presets">> {
    const data = await request(body);
    expect(data).toEqual({
      models: expect.any(Array),
      storage: modelStore ? "windows" : "session",
      presets: expect.any(Object),
    });
    for (const profile of data.models) {
      expect(isCustomModel(profile.id)).toBe(true);
      expect(profile).not.toHaveProperty("key");
    }
    return data;
  }
  const list = () => catalog({ action: "list" });
  const save = (draft: ModelDraft, key?: string, id?: string) => catalog({ action: "save", draft, id, key });
  const verifySave = (draft: ModelDraft, key?: string, id?: string) =>
    catalog({ action: "verifySave", draft, id, key });
  const remove = (id: string) => catalog({ action: "delete", id });

  async function chat(model: string, status = 200) {
    send.mockClear();
    const messages = [
      { role: "system", content: "规则" },
      { role: "user", content: "测试" },
    ];
    await request({ model, messages }, status, "/api/agent");
    expect(send).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  }

  function upstreamBody(url: string, key?: string) {
    expect(send).toHaveBeenCalledTimes(1);
    const [target, init] = send.mock.calls[0]!;
    expect(String(target)).toBe(url);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBe(key ? `Bearer ${key}` : null);
    headers.delete("authorization");
    headers.forEach(expectRedacted);
    const body = String(init?.body);
    expectRedacted(body);
    return JSON.parse(body);
  }

  async function checkRoute(id: string, url: string, key?: string) {
    await chat(id);
    expect(upstreamBody(url, key).model).toBe(draft.modelId);
  }
  return { request, list, save, verifySave, remove, chat, checkRoute, upstreamBody, send, close };
}

it.each(["dev", "preview", "dedicated"] as const)("%s 模型目录独立校验同源、方法和请求类型", async (mode) => {
  const { request, list, send } = await start(mode);
  const body = { action: "save", draft, key: keyA };
  await request(body, 403, route, { headers: { origin: "" } });
  await request(body, 403, route, { headers: { origin: "https://outside.invalid" } });
  await request(undefined, 405, route, { method: "GET" });
  await request(body, 415, route, { headers: { "Content-Type": "text/plain" } });
  await request({ action: "unknown" }, 400);
  expect((await list()).models).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});

it("OpenCode Go 预设只填地址，必须手填密钥，验证与对话共享映射", async () => {
  const server = await start();
  const url = (await server.list()).presets["OpenCode Go"]!;
  expect(url).toBe("https://opencode.ai/inference/go/openai/v1");
  const go = { ...draft, url, effort: "high" as const, maxTokens: 3000 };
  expect(await server.request({ action: "verifySave", draft: go }, 400)).toEqual({ error: "KEY" });
  expect(server.send).not.toHaveBeenCalled();
  server.send.mockResolvedValueOnce(completion());
  const { models } = await server.verifySave(go, goKey);
  const expected = {
    model: FLASH,
    messages: expect.any(Array),
    max_tokens: 3000,
    thinking: { type: "enabled" },
    reasoning_effort: "high",
    response_format: { type: "json_object" },
  };
  const target = url + "/chat/completions";
  expect(server.upstreamBody(target, goKey)).toEqual(expected);
  await server.chat(models[0]!.id);
  expect(server.upstreamBody(target, goKey)).toEqual(expected);
  await server.chat(FLASH, 400);
});

it("浏览器和目录按实际端点限制档位，拒绝时不验证也不保存", async () => {
  const server = await start();
  const url = (await server.list()).presets["OpenCode Go"]!;
  const flash: ModelDraft = { ...draft, url, effort: "medium" };
  const pro: ModelDraft = {
    ...flash,
    modelId: "deepseek-v4-pro",
    url: `${url}/chat/completions/`,
    fullUrl: true,
    effort: "low",
  };
  for (const model of [flash, pro]) {
    expect(allowsEffort(model, model.effort)).toBe(false);
    for (const action of ["save", "verifySave"]) {
      expect(await server.request({ action, draft: model, key: goKey }, 400)).toEqual({ error: "INVALID" });
    }
  }
  expect(server.send).not.toHaveBeenCalled();
  expect((await server.list()).models).toEqual([]);
  const compatible = { ...flash, url: url.replace("opencode.ai", "opencode.ai.invalid") };
  expect(allowsEffort(compatible, compatible.effort)).toBe(true);
  const saved = await server.save(compatible, keyA);
  await server.chat(saved.models[0]!.id);
  expect(server.upstreamBody(`${compatible.url}/chat/completions`, keyA).reasoning_effort).toBe("medium");
});

it("会话目录允许同名和相同上游模型，按独立 ID 鉴权，删除只影响指定模型", async () => {
  const { save, list, remove, chat, checkRoute } = await start("dev");
  const first = await save(draft, keyA);
  expect(first.models).toEqual([{ ...draft, id: expect.any(String), hasKey: true }]);
  const a = first.models[0]!;
  const second = await save(other, keyB);
  expect(second.models).toHaveLength(2);
  const b = second.models.find((profile) => profile.id !== a.id)!;
  expect(b).toEqual({ ...other, id: expect.any(String), hasKey: true });
  expect(await list()).toEqual(second);
  await checkRoute(a.id, `${draft.url}/chat/completions`, keyA);
  await checkRoute(b.id, other.url, keyB);
  await chat(FLASH, 400);
  expect(await remove(a.id)).toEqual({ ...second, models: [b] });
  await chat(a.id, 400);
  await checkRoute(b.id, other.url, keyB);
});

it("无密钥的本地模型不继承 Go 或其他模型的认证，会话重启后清空", async () => {
  const server = await start("preview");
  await server.save(draft, keyA);
  const local = { ...draft, url: "http://127.0.0.1:11434/v1" };
  const { models } = await server.save(local);
  const profile = models.find((item) => item.url === local.url)!;
  expect(profile.hasKey).toBe(false);
  await server.checkRoute(profile.id, `${local.url}/chat/completions`);
  await server.close();
  const fresh = await start("preview");
  expect((await fresh.list()).models).toEqual([]);
});

it("同地址编辑保留密钥，换地址必须显式提供新密钥且立即更新路由", async () => {
  const { save, list, request, checkRoute } = await start();
  const { id } = (await save(draft, keyA)).models[0]!;
  const renamed = { ...draft, name: "改名" };
  const before = await save(renamed, undefined, id);
  expect(before.models).toEqual([{ ...renamed, id, hasKey: true }]);
  await checkRoute(id, `${draft.url}/chat/completions`, keyA);
  const moved = { ...renamed, url: "https://bravo.invalid/v1" };
  await request({ action: "save", id, draft: moved }, 400);
  expect(await list()).toEqual(before);
  await checkRoute(id, `${draft.url}/chat/completions`, keyA);
  expect((await save(moved, keyB, id)).models).toEqual([{ ...moved, id, hasKey: true }]);
  await checkRoute(id, `${moved.url}/chat/completions`, keyB);
});

it("写入失败时编辑和删除均不提交，目录、已缓存的网关与重启后的快照一致", async () => {
  const store = memoryStore();
  const server = await start("dev", store);
  const before = await server.save(draft, keyA);
  const { id } = before.models[0]!;
  await server.checkRoute(id, `${draft.url}/chat/completions`, keyA);
  for (const body of [
    { action: "save", id, draft: other, key: keyB },
    { action: "delete", id },
  ]) {
    store.save.mockRejectedValueOnce(new Error(`${keyA} ${keyB}`));
    await server.request(body, 500);
    expect(await server.list()).toEqual(before);
    await server.checkRoute(id, `${draft.url}/chat/completions`, keyA);
  }
  await server.close();
  const restored = await start("preview", store);
  expect(await restored.list()).toEqual(before);
  await restored.checkRoute(id, `${draft.url}/chat/completions`, keyA);
});

it("注入存储跨 Vite 实例恢复模型与独立密钥，删除也持久生效", async () => {
  const store = memoryStore();
  const first = await start("preview", store);
  const before = await first.save(draft, keyA);
  const { id } = before.models[0]!;
  expect(store.save).toHaveBeenCalled();
  await first.close();
  store.load.mockClear();
  const second = await start("dev", store);
  expect(await second.list()).toEqual(before);
  expect(store.load).toHaveBeenCalled();
  await second.checkRoute(id, `${draft.url}/chat/completions`, keyA);
  const after = await second.remove(id);
  expect(after.models).toEqual([]);
  await second.close();
  const third = await start("preview", store);
  expect(await third.list()).toEqual(after);
  await third.chat(id, 400);
});

it("verifySave 新建时拒绝非协议文本和缺少有效 reply 的 JSON，不产生记录", async () => {
  const store = memoryStore();
  const server = await start("dev", store);
  for (const content of ["连接成功", "{}", '{"reply":"  "}']) {
    server.send.mockResolvedValueOnce(completion(content));
    const result = await server.request({ action: "verifySave", draft, key: keyA }, 422);
    expect(result).toEqual({ error: "PROTOCOL" });
    expect((await server.list()).models).toEqual([]);
    expect(store.save).not.toHaveBeenCalled();
  }
});

it.each([
  { failure: "鉴权失败", status: 401, error: "UPSTREAM", respond: async () => new Response(keyB, { status: 401 }) },
  { failure: "网络异常", status: 502, error: "UPSTREAM", respond: () => Promise.reject(new Error(keyB)) },
  { failure: "协议不符", status: 422, error: "PROTOCOL", respond: async () => completion('{"reply":42}') },
  {
    failure: "回复截断",
    status: 422,
    error: "TRUNCATED",
    respond: async () => Response.json({ choices: [{ finish_reason: "length", message: { content: keyB } }] }),
  },
  {
    failure: "上下文超限",
    status: 413,
    error: "UPSTREAM",
    respond: async () => Response.json({ error: { code: "context_length_exceeded", message: keyB } }, { status: 400 }),
  },
  { failure: "写入失败", status: 500, error: "STORE", respond: async () => completion() },
])("verifySave 编辑时$failure，旧目录、路由和持久快照保持一致", async ({ status, error, respond }) => {
  const store = memoryStore();
  const server = await start("dev", store);
  const before = await server.save(draft, keyA);
  const { id } = before.models[0]!;
  const originalUrl = `${draft.url}/chat/completions`;
  await server.checkRoute(id, originalUrl, keyA);
  server.send.mockClear().mockImplementationOnce(respond);
  store.save.mockClear();
  if (error === "STORE") store.save.mockRejectedValueOnce(new Error(keyB));

  const result = await server.request({ action: "verifySave", id, draft: advanced, key: keyB }, status);
  expect(result).toEqual({ error });
  expect(server.upstreamBody(advanced.url, keyB)).toMatchObject(advancedBody);
  expect(store.save).toHaveBeenCalledTimes(error === "STORE" ? 1 : 0);
  expect(await server.list()).toEqual(before);
  await server.checkRoute(id, originalUrl, keyA);
  await server.close();

  const restored = await start("preview", store);
  expect(await restored.list()).toEqual(before);
  await restored.checkRoute(id, originalUrl, keyA);
});

it("verifySave 使用完整 URL 和高级参数，验证成功后对话沿用相同配置", async () => {
  const server = await start();
  server.send.mockResolvedValueOnce(completion());
  const saved = await server.verifySave(advanced, keyB);
  expect(saved.models).toEqual([{ ...advanced, id: expect.any(String), hasKey: true }]);
  expect(server.upstreamBody(advanced.url, keyB)).toEqual({
    ...advancedBody,
    messages: [
      { role: "system", content: expect.stringContaining('"reply"') },
      { role: "user", content: "测试连接" },
    ],
  });
  await server.chat(saved.models[0]!.id);
  expect(server.upstreamBody(advanced.url, keyB)).toEqual({ ...advancedBody, messages: expect.any(Array) });
});

it("verifySave 和对话在默认配置下只发送 model 与 messages，不重复拼接路径", async () => {
  const server = await start();
  const url = `${draft.url}/chat/completions`;
  const defaults = { ...draft, url: `${url}/`, jsonMode: false };
  server.send.mockResolvedValueOnce(completion());
  const saved = await server.verifySave(defaults, keyA);
  expect(saved.models).toEqual([{ ...defaults, id: expect.any(String), hasKey: true }]);
  const expected = { model: defaults.modelId, messages: expect.any(Array) };
  expect(server.upstreamBody(url, keyA)).toEqual(expected);
  await server.chat(saved.models[0]!.id);
  expect(server.upstreamBody(url, keyA)).toEqual(expected);
});

it("verifySave 在调用上游前拒绝越界或非整数的高级参数", async () => {
  const store = memoryStore();
  const server = await start("dev", store);
  for (const invalid of [{ maxTokens: 0 }, { maxTokens: 1.5 }, { temperature: 2.1 }, { topP: -0.1 }, { topK: 1.5 }]) {
    const body = { action: "verifySave", draft: { ...advanced, ...invalid }, key: keyB };
    expect(await server.request(body, 400)).toEqual({ error: "RANGE" });
  }
  expect(server.send).not.toHaveBeenCalled();
  expect(store.save).not.toHaveBeenCalled();
  expect((await server.list()).models).toEqual([]);
});

it("主动获取兼容模型列表时按同一地址鉴权，去重并仅返回可选 ID，不写目录", async () => {
  const server = await start();
  const saved = await server.save(draft, keyA);
  const id = saved.models[0]!.id;
  const lookup = { action: "discover", id, url: draft.url, fullUrl: false };
  server.send.mockResolvedValueOnce(
    Response.json({
      data: [{ id: "b:8b", owner: keyA }, { id: "a/mini" }, { id: "b:8b" }, { id: keyA }, {}, { id: "bad id" }],
    }),
  );
  expect(await server.request(lookup)).toEqual({ ids: ["a/mini", "b:8b"] });
  const [url, options] = server.send.mock.calls[0]!;
  expect(url).toBe(draft.url + "/models");
  expect(options).toMatchObject({ method: "GET", redirect: "error" });
  expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${keyA}`);
  expect(await server.request({ ...lookup, url: other.url }, 400)).toEqual({ error: "NEW_KEY" });
  expect(await server.request({ ...lookup, url: other.url, key: keyB, fullUrl: true }, 400)).toEqual({
    error: "NO_LIST",
  });
  expect(server.send).toHaveBeenCalledTimes(1);
  expect(await server.list()).toEqual(saved);
});

it("本机模型列表无需密钥，列表不可用时仍可手填，失败响应不包含上游正文", async () => {
  const server = await start("preview");
  const url = "http://127.0.0.1:11434/v1/chat/completions";
  const query = { action: "discover", url, fullUrl: true };
  server.send.mockResolvedValueOnce(Response.json({ data: [{ id: "qwen3:8b" }] }));
  expect(await server.request(query)).toEqual({ ids: ["qwen3:8b"] });
  const [endpoint, options] = server.send.mock.calls[0]!;
  expect(endpoint).toBe("http://127.0.0.1:11434/v1/models");
  expect(new Headers(options?.headers).has("authorization")).toBe(false);
  for (const status of [401, 403, 429]) {
    server.send.mockResolvedValueOnce(new Response(goKey, { status }));
    expect(await server.request(query, status)).toEqual({ error: "UPSTREAM" });
  }
  server.send.mockResolvedValueOnce(Response.json({ data: [] }));
  expect(await server.request(query, 422)).toEqual({ error: "NO_LIST" });
  expect((await server.list()).models).toEqual([]);
  expect((await server.save({ ...draft, url, fullUrl: true })).models[0]?.hasKey).toBe(false);
});

it.runIf(process.platform === "win32")("临时目录中的真实 Windows DPAPI 跨实例恢复验证过的模型", async () => {
  // 每次实例化都显式传入同一临时目录，避免使用用户的默认存储。
  const directory = await mkdtemp(join(tmpdir(), "audiolens-catalog-dpapi-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const first = await start("dev", windowsKeyStore(directory));
  first.send.mockResolvedValueOnce(completion());
  const saved = await first.verifySave(advanced, keyB);
  await first.close();

  const encrypted = await readFile(join(directory, "models.dpapi"));
  expect(encrypted.length).toBeGreaterThan(0);
  for (const text of [keyB, advanced.url, advanced.modelId]) expect(encrypted.includes(text)).toBe(false);

  const restored = await start("preview", windowsKeyStore(directory));
  expect(await restored.list()).toEqual(saved);
  await restored.chat(saved.models[0]!.id);
  expect(restored.upstreamBody(advanced.url, keyB)).toEqual({ ...advancedBody, messages: expect.any(Array) });
});
