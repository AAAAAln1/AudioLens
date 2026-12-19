/**
 * File System Access 适配（Phase 15）：仅在用户手势触发的目录选择内读写。
 */
import { AudioLensError } from "../../core/errors";
import { fileKind, type WorkspaceFile, type WorkspaceHandle } from "./types";

/** 最小目录句柄接口。 */
interface DirectoryHandleLike {
  readonly name: string;
  values(): AsyncIterable<FileSystemHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
}

/** 最小文件/目录句柄接口。 */
interface FileSystemHandleLike {
  readonly kind: "file" | "directory";
  readonly name: string;
}

/** 最小文件句柄接口。 */
interface FileHandleLike {
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
}

/** 选择器窗口接口。 */
interface PickerWindow {
  showDirectoryPicker(options?: { mode?: "read" | "readwrite" }): Promise<DirectoryHandleLike>;
}

/**
 * 判断 File System Access 是否可用。
 *
 * @returns 是否可用
 */
export function isFileSystemAccessSupported(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as PickerWindow).showDirectoryPicker === "function";
}

/**
 * 校验相对路径，禁止父目录与绝对路径。
 *
 * @param path 路径
 * @returns 片段
 * @throws AudioLensError 非法路径
 */
function safeSegments(path: string): string[] {
  if (/^[\\/]/.test(path) || /^[A-Za-z]:/.test(path)) {
    throw new AudioLensError("WORKSPACE_PERMISSION_DENIED", `禁止绝对路径：${path}`);
  }
  const segments = path
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === ".." || segment === ".")) {
    throw new AudioLensError("WORKSPACE_PERMISSION_DENIED", `非法工作区路径：${path}`);
  }
  return segments;
}

/** 工作区最大文件数。 */
const MAX_WORKSPACE_FILES = 10000;

/** 工作区最大递归深度。 */
const MAX_WORKSPACE_DEPTH = 32;

/**
 * 递归枚举文件；超过文件数或深度上限时抛出类型化错误。
 *
 * @param handle 目录
 * @param prefix 前缀
 * @param output 输出
 * @param depth 当前深度
 */
async function collect(handle: DirectoryHandleLike, prefix: string, output: WorkspaceFile[], depth = 0): Promise<void> {
  if (depth > MAX_WORKSPACE_DEPTH) {
    throw new AudioLensError("WORKSPACE_TOO_LARGE", `工作区目录层级超过 ${MAX_WORKSPACE_DEPTH}`);
  }
  for await (const entry of handle.values()) {
    const path = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "directory") {
      await collect(entry as unknown as DirectoryHandleLike, path, output, depth + 1);
    } else {
      if (output.length >= MAX_WORKSPACE_FILES) {
        throw new AudioLensError("WORKSPACE_TOO_LARGE", `工作区文件数量超过 ${MAX_WORKSPACE_FILES}，请选择更小的目录`);
      }
      const file = await (entry as unknown as FileHandleLike).getFile();
      output.push({ path, name: entry.name, size: file.size, kind: fileKind(entry.name) });
    }
  }
}

/**
 * 打开用户选择的目录。
 *
 * @returns 工作区句柄
 * @throws AudioLensError 不支持、权限拒绝或用户取消
 */
export async function openWorkspaceDirectory(): Promise<WorkspaceHandle> {
  if (!isFileSystemAccessSupported()) {
    throw new AudioLensError("WORKSPACE_UNAVAILABLE", "当前浏览器不支持目录选择");
  }
  let root: DirectoryHandleLike;
  try {
    root = await (window as unknown as PickerWindow).showDirectoryPicker({ mode: "readwrite" });
  } catch (error) {
    throw new AudioLensError("WORKSPACE_PERMISSION_DENIED", error instanceof Error ? error.message : "目录权限被拒绝");
  }
  const rootName = root.name;
  return {
    rootName,
    async listFiles(): Promise<WorkspaceFile[]> {
      const files: WorkspaceFile[] = [];
      await collect(root, "", files);
      return files.sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(path: string): Promise<File> {
      const segments = safeSegments(path);
      let directory = root;
      for (let index = 0; index < segments.length - 1; index += 1) {
        directory = await directory.getDirectoryHandle(segments[index] ?? "");
      }
      const handle = await directory.getFileHandle(segments[segments.length - 1] ?? "");
      return handle.getFile();
    },
    async writeFile(path: string, data: Blob): Promise<void> {
      const segments = safeSegments(path);
      let directory = root;
      for (let index = 0; index < segments.length - 1; index += 1) {
        directory = await directory.getDirectoryHandle(segments[index] ?? "", { create: true });
      }
      const handle = await directory.getFileHandle(segments[segments.length - 1] ?? "", { create: true });
      const writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();
    },
    async createOutputDirectory(name: string): Promise<void> {
      const segments = safeSegments(name);
      let directory = root;
      for (const segment of segments) {
        directory = await directory.getDirectoryHandle(segment, { create: true });
      }
    },
    async exists(path: string): Promise<boolean> {
      const segments = safeSegments(path);
      try {
        let directory = root;
        for (let index = 0; index < segments.length - 1; index += 1) {
          directory = await directory.getDirectoryHandle(segments[index] ?? "");
        }
        await directory.getFileHandle(segments[segments.length - 1] ?? "");
        return true;
      } catch {
        return false;
      }
    },
  };
}
