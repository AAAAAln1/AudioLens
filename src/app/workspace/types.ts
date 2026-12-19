/**
 * 工作区类型（Phase 15）。
 */

/** 工作区文件类型。 */
export type WorkspaceFileKind = "audio" | "video" | "other";

/** 工作区文件。 */
export interface WorkspaceFile {
  /** 相对路径。 */
  readonly path: string;
  /** 文件名。 */
  readonly name: string;
  /** 字节数。 */
  readonly size: number;
  /** 类型。 */
  readonly kind: WorkspaceFileKind;
}

/** 工作区句柄。 */
export interface WorkspaceHandle {
  /** 根目录名。 */
  readonly rootName: string;
  /** 列出文件。 */
  listFiles(): Promise<WorkspaceFile[]>;
  /** 读取文件。 */
  readFile(path: string): Promise<File>;
  /** 写入文件。 */
  writeFile(path: string, data: Blob): Promise<void>;
  /** 创建输出目录。 */
  createOutputDirectory(name: string): Promise<void>;
  /** 判断输出路径是否已存在（可选；用于避免覆盖旧输出）。 */
  exists?(path: string): Promise<boolean>;
}

/** 工作区统计。 */
export interface WorkspaceStats {
  /** 文件数量。 */
  readonly fileCount: number;
  /** 总字节数。 */
  readonly totalBytes: number;
  /** 支持格式数量。 */
  readonly supportedCount: number;
}

/** 音频扩展名。 */
export const AUDIO_EXTENSIONS: readonly string[] = [".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"];

/** 视频扩展名。 */
export const VIDEO_EXTENSIONS: readonly string[] = [".mp4", ".mov", ".mkv", ".webm"];

/**
 * 判断文件类型。
 *
 * @param name 文件名
 * @returns 类型
 */
export function fileKind(name: string): WorkspaceFileKind {
  const lower = name.toLowerCase();
  if (AUDIO_EXTENSIONS.some((extension) => lower.endsWith(extension))) {
    return "audio";
  }
  if (VIDEO_EXTENSIONS.some((extension) => lower.endsWith(extension))) {
    return "video";
  }
  return "other";
}

/**
 * 计算工作区统计。
 *
 * @param files 文件列表
 * @returns 统计
 */
export function workspaceStats(files: readonly WorkspaceFile[]): WorkspaceStats {
  let totalBytes = 0;
  let supportedCount = 0;
  for (const file of files) {
    totalBytes += file.size;
    if (file.kind !== "other") {
      supportedCount += 1;
    }
  }
  return { fileCount: files.length, totalBytes, supportedCount };
}
