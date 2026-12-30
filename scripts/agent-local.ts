import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Connect, Plugin } from "vite";
import { createAgentGateway } from "./agent-gateway";
import { createModelCatalog, type ModelStore } from "./agent-models";
import { revealInExplorer, saveLocalExport } from "./local-export";

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// 只通过匿名管道传递数据，命令行和子进程环境均不携带密钥。
function dpapi(action: "Protect" | "Unprotect", input: Buffer): Promise<Buffer> {
  const root = process.env.SystemRoot || "C:\\Windows";
  const executable = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    try {
      $result = [Security.Cryptography.ProtectedData]::${action}($data, $null, $scope)
      [Console]::Out.Write([Convert]::ToBase64String($result))
    } finally {
      [Array]::Clear($data, 0, $data.Length)
      if ($null -ne $result) { [Array]::Clear($result, 0, $result.Length) }
    }`;
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: { SystemRoot: root, TEMP: process.env.TEMP, TMP: process.env.TMP },
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout) => {
        const data = Buffer.from(stdout || "", "base64");
        if (error || !data.length) reject(new Error("DPAPI 操作失败"));
        else resolve(data);
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(input.toString("base64"));
  });
}

export function windowsKeyStore(directory: string): ModelStore {
  const file = join(directory, "models.dpapi");
  return {
    async load() {
      const data = await readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!data) return undefined;
      const plain = await dpapi("Unprotect", data);
      try {
        return plain.toString("utf8");
      } finally {
        plain.fill(0);
      }
    },
    async save(key: string) {
      // 无论加密是否成功，都及时清理可覆写的临时明文缓冲区。
      const plain = Buffer.from(key);
      const data = await dpapi("Protect", plain).finally(() => plain.fill(0));
      await mkdir(directory, { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, data, { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}

function localOrigin(req: IncomingMessage) {
  const { remoteAddress, localAddress, localPort } = req.socket;
  if (!loopback.has(remoteAddress ?? "") || !loopback.has(localAddress ?? "") || !localPort) return;
  const port = localPort === 80 ? "" : `:${localPort}`;
  const host = req.headers.host;
  if (["localhost", "127.0.0.1", "[::1]"].some((name) => host === name + port)) return `http://${host}`;
}

function reply(res: ServerResponse, status: number) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: `AGENT_GATEWAY_${status}` }));
}

interface LocalOptions {
  modelStore?: ModelStore | null;
  send?: typeof fetch;
  dedicated?: { origin: string; html: string };
  /** 本机导出的 result 目录；null 关闭本地落盘（自动化测试与纯网关模式）。 */
  exportDir?: string | null;
  /** 导出完成后打开目录并选中文件的实现，测试可注入。 */
  reveal?: (filePath: string) => void;
}

const agentMeta = '<meta name="audiolens-local-agent" content="1">';
const exportMeta = '<meta name="audiolens-local-export" content="1">';

/** 解析本机导出的 result 目录；未显式指定时，开发环境默认落在项目 result/。 */
function resolveExportDir(options: LocalOptions): string | null {
  if (options.exportDir !== undefined) {
    return options.exportDir;
  }
  if (options.dedicated || process.env.PLAYWRIGHT_TEST) {
    return null;
  }
  return join(process.cwd(), "result");
}

/** 根据是否启用本地落盘生成页面能力标记。 */
function headMeta(exportDir: string | null): string {
  return exportDir ? agentMeta + exportMeta : agentMeta;
}

export async function createLocalMiddleware(
  options: LocalOptions,
  previewIndex?: string,
): Promise<Connect.NextHandleFunction> {
  const { dedicated, send } = options;
  const exportDir = resolveExportDir(options);
  const head = headMeta(exportDir);
  const directory = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "AudioLens");
  const modelStore =
    options.modelStore !== undefined
      ? options.modelStore
      : process.platform === "win32"
        ? windowsKeyStore(directory)
        : null;
  const catalog = await createModelCatalog(modelStore, send);
  if (dedicated) process.stdout.write(`AudioLens · ${dedicated.origin}/\n`);
  // localhost 与回环 IP 共享同一进程的并发上限。
  const slots = { active: 0 };
  const gateways = new Map<string, ReturnType<typeof createAgentGateway>>();

  return (req, res, next) => {
    const path = req.url?.split("?")[0];
    const origin = localOrigin(req);
    if (dedicated && origin !== dedicated.origin) return reply(res, 403);
    if (path === "/api/local/export") {
      if (!exportDir) return reply(res, 404);
      if (!origin || req.headers.origin !== origin) return reply(res, 403);
      if (req.method !== "POST") return reply(res, 405);
      const name = new URL(req.url ?? "/", "http://localhost").searchParams.get("name") ?? "";
      void saveLocalExport(req, res, exportDir, name, options.reveal ?? revealInExplorer);
      return;
    }
    if (path?.startsWith("/api/agent/") && path !== "/api/agent/models") return reply(res, 404);
    if (path === "/api/agent" || path === "/api/agent/models") {
      if (!origin || req.headers.origin !== origin) return reply(res, 403);
      if (path === "/api/agent/models") return void catalog.handle(req, res);
      const gateway = gateways.get(origin) ?? createAgentGateway(origin, catalog.lookup, send, undefined, slots);
      gateways.set(origin, gateway);
      return void gateway.handle(req, res);
    }
    if (
      origin &&
      previewIndex &&
      (path === "/" || path === "/index.html") &&
      ["GET", "HEAD"].includes(req.method ?? "")
    ) {
      const page = dedicated ? Promise.resolve(dedicated.html) : readFile(previewIndex, "utf8");
      void page.then((html) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html.replace("</head>", `${head}</head>`));
      }, next);
      return;
    }
    next();
  };
}

export function localAgentPlugin(options: LocalOptions = {}): Plugin {
  const head = headMeta(resolveExportDir(options));

  async function install(middlewares: Connect.Server, previewIndex?: string) {
    middlewares.use(await createLocalMiddleware(options, previewIndex));
  }

  return {
    name: "audiolens-local-agent",
    apply: "serve",
    configureServer: (server) => install(server.middlewares),
    configurePreviewServer: (server) =>
      install(server.middlewares, resolve(server.config.root, server.config.build.outDir, "index.html")),
    transformIndexHtml: (html) => html.replace("</head>", `${head}</head>`),
  };
}
