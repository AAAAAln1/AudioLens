/**
 * 资源样片加载：从静态目录抓取原始媒体文件与预生成的快速解码资源。
 *
 * 与内存合成样片分离，核心层不读取外部文件，静态资源只在运行时层加载。
 */
import { bundlePaths } from "../core/audio/samples";
import { AudioLensError } from "../core/errors";
import type { VideoProbe } from "../core/video/probe";

// 根据文件身份识别内置样片，避免对用户导入的同名视频展示演示引导。
const demos = new WeakSet<File>();
const demoPaths = new WeakMap<File, string>();
// 预热与点击共用同一请求，避免重复下载样片文件。
const pending = new Map<string, Promise<Blob>>();

export function isDemoFile(file: File): boolean {
  return demos.has(file);
}

/** 内置样片对应的静态资源路径。 */
export function demoAssetPath(file: File): string | undefined {
  return demoPaths.get(file);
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

/** 预热样片快速解码资源（音频、探测信息、封面）与原片。 */
export function prefetchSampleBundle(assetPath: string): void {
  const paths = bundlePaths(assetPath);
  for (const path of [assetPath, paths.audio, paths.probe, paths.poster]) {
    void requestSample(path).catch(() => undefined);
  }
}

/**
 * 加载样片预生成的解码资源，避免导入时下载并启动 FFmpeg 内核。
 *
 * @param assetPath 样片原片路径
 * @returns 音频、探测信息与封面；任一必需资源不可用时返回 null，由调用方回退到原视频路径
 */
export async function loadSampleBundle(
  assetPath: string,
): Promise<{ audio: Blob; probe: VideoProbe; poster: Blob | null } | null> {
  const paths = bundlePaths(assetPath);
  try {
    const audioTask = requestSample(paths.audio);
    const probeTask = requestSample(paths.probe);
    const posterTask = requestSample(paths.poster).catch(() => null);
    pending.delete(paths.audio);
    pending.delete(paths.probe);
    pending.delete(paths.poster);
    const [audio, probeBlob, poster] = await Promise.all([audioTask, probeTask, posterTask]);
    const probe = JSON.parse(await probeBlob.text()) as VideoProbe;
    if (
      !probe ||
      !Array.isArray(probe.videoStreams) ||
      !Array.isArray(probe.audioStreams) ||
      !Number.isFinite(probe.durationSamples)
    ) {
      return null;
    }
    return { audio, probe, poster };
  } catch {
    return null;
  }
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
  const type = /\.mp3$/i.test(assetPath) ? "audio/mpeg" : /\.wav$/i.test(assetPath) ? "audio/wav" : "video/mp4";
  const file = new File([blob], fileName, { type });
  demos.add(file);
  demoPaths.set(file, assetPath);
  return file;
}
