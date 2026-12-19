/**
 * 导出落盘辅助。
 *
 * - 本机便携版：把结果字节 POST 给本机 Node 服务写入 result 目录，写入成功后由服务自动打开文件夹并选中新文件。
 * - 服务器部署版：使用 Blob + URL.createObjectURL 触发浏览器下载，下载完成后立即 revokeObjectURL。
 */

/** 下载函数类型。 */
export type DownloadFn = (blob: Blob, fileName: string) => void;

/** 本机便携版落盘接口路径。 */
const LOCAL_EXPORT_PATH = "/api/local/export";

/**
 * 判断当前页面是否由本机便携版服务托管（存在本地落盘能力）。
 *
 * @returns 是否启用本地 result 落盘
 */
function hasLocalExport(): boolean {
  return (
    typeof document !== "undefined" &&
    typeof location !== "undefined" &&
    typeof fetch === "function" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) &&
    Boolean(document.querySelector('meta[name="audiolens-local-export"]'))
  );
}

/**
 * 本机便携版：提交结果字节给本机服务写入 result 目录并选中新文件。
 * 失败时返回 false，由调用方回退到浏览器下载。
 *
 * @param blob 文件内容
 * @param fileName 文件名
 * @param fetchImpl fetch 实现（测试可注入）
 * @returns 是否写入成功
 */
export async function saveToLocalResult(
  blob: Blob,
  fileName: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${LOCAL_EXPORT_PATH}?name=${encodeURIComponent(fileName)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: blob,
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 服务器部署版：触发浏览器下载。
 *
 * @param blob 文件内容
 * @param fileName 文件名
 * @throws Error 当前环境不支持下载
 */
export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("当前环境不支持文件下载");
  }
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 导出落盘入口：本机便携版写入 result 目录，服务器部署版走浏览器下载。
 *
 * @param blob 文件内容
 * @param fileName 文件名
 * @throws Error 服务器部署版当前环境不支持下载
 */
export function triggerDownload(blob: Blob, fileName: string): void {
  // 本机便携版：不经过浏览器下载管理器，直接落到便携包旁的 result 文件夹。
  if (hasLocalExport()) {
    void saveToLocalResult(blob, fileName).then((saved) => {
      if (saved) {
        return;
      }
      // 本地服务不可写（如目录只读）时回退到浏览器下载，保证结果不丢。
      try {
        triggerBrowserDownload(blob, fileName);
      } catch {
        // 两种落盘方式都不可用时保持静默，与原异步链路一致。
      }
    });
    return;
  }
  // 服务器部署版：通过浏览器下载把结果交给用户。
  triggerBrowserDownload(blob, fileName);
}
