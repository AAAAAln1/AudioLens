/**
 * 资源样片加载：从静态目录抓取原始媒体文件。
 *
 * 与内存合成样片分离，核心层不读取外部文件，静态资源只在运行时层加载。
 */
import { AudioLensError } from "../core/errors";

// 根据文件身份识别内置样片，避免对用户导入的同名视频展示演示引导。
const demos = new WeakSet<File>();
// 预热与点击共用同一请求，避免重复下载样片文件。
const pending = new Map<string, Promise<Blob>>();
export function isDemoFile(file: File): boolean {
  return demos.has(file);
}

async function fetchSample(assetPath: string): Promise<Blob> {
  // 相对路径由浏览器按文档地址解析，站点部署在子路径下同样成立。
  const response = await fetch(assetPath);
  if (!response.ok) {
    throw new AudioLensError("DECODE_FAILED", `样片加载失败：${response.status}`);
  }
  return response.blob();
}

function requestSample(assetPath: string): Promise<Blob> {
  const existing = pending.get(assetPath);
  if (existing) return existing;
  const task = fetchSample(assetPath);
  pending.set(assetPath, task);
  // 失败时移除，允许用户再次点击样片时重试。
  task.catch(() => {
    if (pending.get(assetPath) === task) pending.delete(assetPath);
  });
  return task;
}

/** 预热样片下载：只发起请求并留存结果，供随后点击复用；失败时静默，点击时重试。 */
export function prefetchSampleAsset(assetPath: string): void {
  void requestSample(assetPath).catch(() => undefined);
}

/**
 * 加载完整视频，保留文件类型，供工作台提取和回封音轨。
 *
 * @param assetPath 相对站点根的路径
 * @param fileName 展示名
 * @returns 尚未解码的原片
 */
export async function loadSampleAsset(assetPath: string, fileName: string): Promise<File> {
  const task = requestSample(assetPath);
  pending.delete(assetPath);
  const blob = await task;
  const file = new File([blob], fileName, { type: "video/mp4" });
  demos.add(file);
  return file;
}
