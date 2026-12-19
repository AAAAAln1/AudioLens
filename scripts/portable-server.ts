import { execFile } from "node:child_process";
import { readFileSync, createReadStream } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalMiddleware } from "./agent-local";
import { assetType, digest, inventory } from "./portable-files";

const root = fileURLToPath(new URL("./app/", import.meta.url));
const host = "127.0.0.1";

function openBrowser(address: string) {
  process.stdout.write(`AudioLens 已就绪。浏览器没有自动打开时，请复制此地址打开网页\n${address}/\n`);
  if (process.argv.includes("--no-open")) return;
  const explorer = join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
  execFile(explorer, [`${address}/`], { windowsHide: true }, () => {});
}

function listen(server: Server, port: number) {
  return new Promise<boolean>((resolve, reject) => {
    function failed(error: NodeJS.ErrnoException) {
      server.off("listening", ready);
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    }
    function ready() {
      server.off("error", failed);
      resolve(true);
    }
    server.once("error", failed).once("listening", ready).listen(port, host);
  });
}

async function start() {
  const files = inventory(root);
  const manifest = JSON.stringify(files);
  if (manifest !== readFileSync(new URL("./files.json", import.meta.url), "utf8")) throw new Error("文件校验失败");
  const version = digest(manifest + digest(readFileSync(fileURLToPath(import.meta.url))));
  // 本机导出结果落在便携包根目录的 result 文件夹。
  const middleware = await createLocalMiddleware(
    { exportDir: join(root, "..", "..", "result") },
    join(root, "index.html"),
  );
  const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    if (req.headers.host !== `${host}:${req.socket.localPort}`) return res.writeHead(403).end();
    middleware(req, res, (error) => {
      if (error) return res.writeHead(500).end();
      if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
      if (req.url === "/health") return res.writeHead(200, { "X-AudioLens": version }).end();
      // 仅允许读取清单中的静态资源，运行时及配置不在站点目录内。
      const name = req.url?.split("?")[0]?.slice(1) ?? "";
      const mime = assetType(name);
      if (!mime || !Object.hasOwn(files, name)) return res.writeHead(404).end();
      res.setHeader("Content-Type", mime);
      if (req.method === "HEAD") return res.end();
      createReadStream(join(root, name))
        .on("error", () => res.destroy())
        .pipe(res);
    });
  });
  for (let port = 5279; port <= 5285; port++) {
    const origin = `http://${host}:${port}`;
    if (await listen(server, port)) {
      process.stdout.write("处理文件时请保留此窗口，使用结束后关闭窗口即可退出。\n");
      return openBrowser(origin);
    }
    const check = await fetch(`${origin}/health`, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(750),
    }).catch(() => null);
    if (check?.headers.get("X-AudioLens") === version) return openBrowser(origin);
  }
  process.stderr.write("本机端口被占用，请关闭之前的 AudioLens 窗口后重新启动。\n");
  process.exitCode = 1;
}

start().catch(() => {
  process.stderr.write(
    "AudioLens 启动失败。请先将压缩包全部解压到新文件夹，再双击启动。如果仍失败，请重新获取完整压缩包。\n",
  );
  process.exitCode = 1;
});
