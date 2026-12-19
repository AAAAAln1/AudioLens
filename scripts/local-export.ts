/**
 * 本机便携版导出落盘：把页面提交的结果字节写入 result 目录。
 *
 * 调用方负责校验请求方法、同源来源与能力开关；本模块只负责文件名清洗、
 * 流式写入、重名编号，以及写入完成后在资源管理器中选中新文件。
 */
import { execFile } from "node:child_process";
import { mkdir, open, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

/** 文件名最大长度（含扩展名）。 */
const MAX_NAME_LENGTH = 120;

/** 单次导出最多尝试的重名序号。 */
const MAX_NAME_ATTEMPTS = 1000;

/** Windows 保留设备名。 */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/**
 * 清洗导出文件名：只取最后一段路径，移除非法字符并规避保留名。
 *
 * @param raw 页面传入的原始文件名
 * @returns 可安全写入 result 目录的文件名
 */
export function sanitizeExportName(raw: string): string {
  const last = raw.split(/[\\/]/).pop() ?? "";
  let name = last
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!name || name === "." || name === "..") {
    name = "export";
  }
  if (RESERVED_NAME.test(name)) {
    name = `_${name}`;
  }
  if (name.length > MAX_NAME_LENGTH) {
    const extension = extname(name);
    const keep = Math.max(1, MAX_NAME_LENGTH - extension.length);
    name = `${name.slice(0, keep)}${extension}`;
  }
  return name;
}

/**
 * 在资源管理器中打开 result 目录并选中文件（非 Windows 平台跳过）。
 *
 * @param filePath 已写入文件的完整路径
 */
export function revealInExplorer(filePath: string): void {
  if (process.platform !== "win32") {
    return;
  }
  const explorer = join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
  try {
    // 不能传 windowsHide：否则资源管理器窗口会以隐藏方式创建，用户看不到。
    execFile(explorer, ["/select,", filePath], () => undefined);
  } catch {
    // 打开目录失败不影响导出结果。
  }
}

/**
 * 为重名文件生成序号：`a.wav` → `a (2).wav`。
 *
 * @param name 已清洗的文件名
 * @param index 序号，从 1 开始
 * @returns 候选文件名
 */
function numberedName(name: string, index: number): string {
  if (index === 1) {
    return name;
  }
  const extension = extname(name);
  const base = name.slice(0, name.length - extension.length);
  return `${base} (${index})${extension}`;
}

interface SavedFile {
  readonly name: string;
  readonly path: string;
}

/**
 * 以独占方式创建文件并流式写入请求体；重名时自动追加序号。
 *
 * @param exportDir result 目录
 * @param name 已清洗的文件名
 * @param body 请求体字节流
 * @returns 实际保存的文件名与完整路径
 */
async function writeUnique(exportDir: string, name: string, body: IncomingMessage): Promise<SavedFile> {
  const directory = resolve(exportDir);
  await mkdir(directory, { recursive: true });
  for (let index = 1; index <= MAX_NAME_ATTEMPTS; index += 1) {
    const candidate = numberedName(name, index);
    const target = join(directory, candidate);
    let handle;
    try {
      // wx 原子占位，避免并发导出互相覆盖。
      handle = await open(target, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw error;
    }
    try {
      await pipeline(body, handle.createWriteStream());
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(target).catch(() => undefined);
      throw error;
    }
    return { name: candidate, path: target };
  }
  throw new Error("同名文件过多");
}

/**
 * 写入响应 JSON。
 *
 * @param res 响应
 * @param status 状态码
 * @param payload 响应体
 */
function replyJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

/**
 * 保存一次本地导出，写入成功后自动打开 result 目录并选中新文件。
 *
 * @param req 请求（请求体为文件字节流）
 * @param res 响应
 * @param exportDir result 目录
 * @param requestedName 页面提供的文件名
 * @param reveal 写入后打开目录并选中的实现（测试可注入）
 */
export async function saveLocalExport(
  req: IncomingMessage,
  res: ServerResponse,
  exportDir: string,
  requestedName: string,
  reveal: (filePath: string) => void = revealInExplorer,
): Promise<void> {
  try {
    const saved = await writeUnique(exportDir, sanitizeExportName(requestedName), req);
    replyJson(res, 200, { name: saved.name });
    try {
      reveal(saved.path);
    } catch {
      // 打开目录失败不影响导出结果。
    }
  } catch {
    if (!res.headersSent) {
      replyJson(res, 500, { error: "EXPORT_SAVE_FAILED" });
    } else {
      res.destroy();
    }
  }
}
