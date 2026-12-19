import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalMiddleware } from "../../scripts/agent-local";
import { sanitizeExportName } from "../../scripts/local-export";
import { saveToLocalResult } from "../../src/app/download";

const servers: Server[] = [];
const directories: string[] = [];

async function startLocalServer(exportDir: string | null, previewIndex?: string) {
  const reveal = vi.fn<(filePath: string) => void>();
  const middleware = await createLocalMiddleware({ exportDir, modelStore: null, reveal }, previewIndex);
  const server = createServer((req, res) => {
    middleware(req, res, () => {
      res.writeHead(404).end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("测试服务启动失败");
  }
  return { origin: `http://127.0.0.1:${address.port}`, reveal };
}

async function createResultDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "audiolens-result-"));
  directories.push(directory);
  return directory;
}

async function postExport(origin: string, name: string, body: string, headers: Record<string, string> = {}) {
  return fetch(`${origin}/api/local/export?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/octet-stream", ...headers },
    body,
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("sanitizeExportName", () => {
  it.each([
    ["../../evil.wav", "evil.wav"],
    ["C:\\temp\\a-b.wav", "a-b.wav"],
    ['a<b>c:d"e|f?g*.wav', "a_b_c_d_e_f_g_.wav"],
    ["CON.wav", "_CON.wav"],
    ["...", "export"],
    ["", "export"],
  ])("清洗 %s", (input, expected) => {
    expect(sanitizeExportName(input)).toBe(expected);
  });

  it("超长文件名截断并保留扩展名", () => {
    const name = sanitizeExportName(`${"长".repeat(200)}.wav`);
    expect(name.length).toBeLessThanOrEqual(120);
    expect(name.endsWith(".wav")).toBe(true);
  });
});

describe("本机 result 导出接口", () => {
  it("同源 POST 写入文件并选中新文件", async () => {
    const directory = await createResultDir();
    const { origin, reveal } = await startLocalServer(directory);
    const response = await postExport(origin, "测试 音频-audiolens.wav", "audio-bytes");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: "测试 音频-audiolens.wav" });
    const target = join(directory, "测试 音频-audiolens.wav");
    expect(await readFile(target, "utf8")).toBe("audio-bytes");
    expect(reveal).toHaveBeenCalledWith(target);
  });

  it("同名文件自动追加序号", async () => {
    const directory = await createResultDir();
    const { origin, reveal } = await startLocalServer(directory);
    const first = await postExport(origin, "采访-audiolens.wav", "first");
    const second = await postExport(origin, "采访-audiolens.wav", "second");
    expect(await first.json()).toEqual({ name: "采访-audiolens.wav" });
    expect(await second.json()).toEqual({ name: "采访-audiolens (2).wav" });
    expect(await readFile(join(directory, "采访-audiolens.wav"), "utf8")).toBe("first");
    expect(await readFile(join(directory, "采访-audiolens (2).wav"), "utf8")).toBe("second");
    expect(reveal).toHaveBeenLastCalledWith(join(directory, "采访-audiolens (2).wav"));
  });

  it("路径穿越文件名被限制在 result 目录内", async () => {
    const directory = await createResultDir();
    const { origin } = await startLocalServer(directory);
    const response = await postExport(origin, "../../escape.wav", "safe");
    expect(await response.json()).toEqual({ name: "escape.wav" });
    expect(await readFile(join(directory, "escape.wav"), "utf8")).toBe("safe");
  });

  it("拒绝跨站请求与非 POST 方法", async () => {
    const directory = await createResultDir();
    const { origin } = await startLocalServer(directory);
    const crossSite = await postExport(origin, "a.wav", "x", { Origin: "https://evil.example" });
    expect(crossSite.status).toBe(403);
    const get = await fetch(`${origin}/api/local/export?name=a.wav`, { headers: { Origin: origin } });
    expect(get.status).toBe(405);
  });

  it("关闭本地导出时返回 404", async () => {
    const { origin } = await startLocalServer(null);
    const response = await postExport(origin, "a.wav", "x");
    expect(response.status).toBe(404);
  });

  it("启用本地导出时页面注入落盘能力标记", async () => {
    const directory = await createResultDir();
    const index = join(directory, "index.html");
    await writeFile(index, "<html><head></head><body></body></html>", "utf8");
    const { origin } = await startLocalServer(directory, index);
    const html = await (await fetch(`${origin}/`)).text();
    expect(html).toContain('meta name="audiolens-local-export"');
    const disabled = await startLocalServer(null, index);
    expect(await (await fetch(`${disabled.origin}/`)).text()).not.toContain('meta name="audiolens-local-export"');
  });
});

describe("saveToLocalResult", () => {
  it("向本机导出接口提交原始字节", async () => {
    const blob = new Blob(["data"]);
    const fetchMock = vi.fn(async () => ({ ok: true }) as Response);
    await expect(saveToLocalResult(blob, "报告.wav", fetchMock as unknown as typeof fetch)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(`/api/local/export?name=${encodeURIComponent("报告.wav")}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: blob,
    });
  });

  it("请求异常或非 2xx 时返回 false 以便回退", async () => {
    const failed = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(saveToLocalResult(new Blob(["x"]), "a.wav", failed as unknown as typeof fetch)).resolves.toBe(false);
    const rejected = vi.fn(async () => ({ ok: false }) as Response);
    await expect(saveToLocalResult(new Blob(["x"]), "a.wav", rejected as unknown as typeof fetch)).resolves.toBe(false);
  });
});
