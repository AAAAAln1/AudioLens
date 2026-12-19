import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, preview, type InlineConfig } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import { localAgentPlugin, windowsKeyStore } from "../../../scripts/agent-local";

const fake = "oc_sk_FAKE_local";
const html = "<html><head></head><body>AudioLens</body></html>";
const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanup.length) await cleanup.pop()!();
});

async function temporaryDirectory() {
  const root = await mkdtemp(join(tmpdir(), "audiolens-local-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

function memoryStore() {
  return {
    load: vi.fn(async (): Promise<string | undefined> => undefined),
    save: vi.fn<(key: string) => Promise<void>>().mockResolvedValue(undefined),
  };
}

async function start(mode: "dev" | "preview" | "dedicated", store: ReturnType<typeof windowsKeyStore> | null) {
  const root = await temporaryDirectory();
  await writeFile(join(root, "index.html"), html);
  const send = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: "模拟回复" } }] }));
  const dedicated = { origin: "", html: html.replace("AudioLens", "专服") };
  const listen = { host: "127.0.0.1", port: 0, cors: false };
  const config: InlineConfig = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "silent",
    server: listen,
    preview: listen,
    build: { outDir: root },
    plugins: [localAgentPlugin({ modelStore: store, send, ...(mode === "dedicated" ? { dedicated } : {}) })],
  };
  const server = mode === "dev" ? await (await createServer(config)).listen() : await preview(config);
  const http = server.httpServer!;
  cleanup.push(async () => {
    if ("closeAllConnections" in http) http.closeAllConnections();
    if ("close" in server) await server.close();
    else await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("缺少回环端口");
  const origin = `http://127.0.0.1:${address.port}`;
  dedicated.origin = origin;
  async function post(body: string, headers = {}, path = "/api/agent/models") {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { origin, "Content-Type": "application/json", ...headers },
      body,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json();
    expect(JSON.stringify(data)).not.toContain(fake);
    return { status: response.status, data };
  }
  const chat = (model: string) =>
    post(
      JSON.stringify({
        model,
        messages: [
          { role: "system", content: "规则" },
          { role: "user", content: "测试" },
        ],
      }),
      {},
      "/api/agent",
    );
  return { origin, post, chat, send, page: async () => (await fetch(origin)).text() };
}

it.each(["dev", "preview", "dedicated"] as const)("%s 只暴露目录入口，忽略环境凭据和旧接口", async (mode) => {
  vi.stubEnv("OPENCODE_GO_API_KEY", fake);
  vi.stubEnv("OPENCODE_API_KEY", fake);
  const store = memoryStore();
  const { post, chat, page, send } = await start(mode, store);
  const html = await page();
  expect(html).toContain('name="audiolens-local-agent"');
  expect(html).not.toContain('name="audiolens-agent-model"');
  if (mode === "dedicated") expect(html).toContain("专服");
  for (const body of ["{}", JSON.stringify({ key: fake })]) {
    expect((await post(body, {}, "/api/agent/key")).status).toBe(404);
  }
  const { data } = await post(JSON.stringify({ action: "list" }));
  expect(data.models).toEqual([]);
  expect(data).not.toHaveProperty("go");
  for (const model of ["deepseek-v4.1-flash", "deepseek-v4.1-flash-free", "deepseek-v4-pro"]) {
    expect((await chat(model)).status).toBe(400);
  }
  expect(store.save).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("拒绝跨源、错误方法、错误类型、非法结构和超限请求", async () => {
  const store = memoryStore();
  const { post, origin, send } = await start("dev", store);
  for (const path of ["/api/agent", "/api/agent/models"]) {
    const status = await new Promise((resolve, reject) => {
      const req = request(
        origin + path,
        {
          method: "POST",
          headers: {
            host: "outside.invalid",
            origin: "http://outside.invalid",
            "content-type": "application/json",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end("{}");
    });
    expect(status).toBe(403);
    expect((await post("{}", { origin: "https://example.org" }, path)).status).toBe(403);
    expect((await fetch(origin + path, { headers: { origin } })).status).toBe(405);
  }
  expect((await post("{}", { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await post("x".repeat(16385))).status).toBe(413);
  for (const body of [
    "{",
    "null",
    "[]",
    '{"key":1}',
    '{"key":" "}',
    '{"key":"bad"}',
    JSON.stringify({ key: fake, x: 1 }),
  ]) {
    expect((await post(body)).status).toBe(400);
  }
  expect(store.save).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("目录加载失败不回退到旧凭据，也不覆盖原文件", async () => {
  const store = memoryStore();
  store.load.mockRejectedValue(new Error(fake));
  const { post, send } = await start("preview", store);
  expect(await post(JSON.stringify({ action: "list" }))).toEqual({ status: 500, data: { error: "LOAD" } });
  expect(store.save).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.runIf(process.platform === "win32")("临时目录 DPAPI 密文跨实例恢复并覆盖", async () => {
  const root = await temporaryDirectory();
  const store = windowsKeyStore(root);
  expect(await store.load()).toBeUndefined();
  await store.save(fake);
  const files = await readdir(root);
  expect(files).toEqual(["models.dpapi"]);
  expect((await readFile(join(root, files[0]!))).includes(fake)).toBe(false);
  expect(await windowsKeyStore(root).load()).toBe(fake);
  await store.save(fake + "2");
  expect(await windowsKeyStore(root).load()).toBe(fake + "2");
});
