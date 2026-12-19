/**
 * 文件输入回退（Phase 15）：<input type="file" multiple>、拖拽与 webkitdirectory。
 */
import { AudioLensError } from "../../core/errors";
import { fileKind, type WorkspaceFile, type WorkspaceHandle } from "./types";

/**
 * 由文件列表构造回退工作区（只读）。
 *
 * @param files 文件
 * @param rootName 根名
 * @returns 工作区句柄
 */
export function createFallbackWorkspace(files: readonly File[], rootName = "本地文件"): WorkspaceHandle {
  const entries = files.map((file) => ({
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    file,
  }));
  return {
    rootName,
    async listFiles(): Promise<WorkspaceFile[]> {
      return entries
        .map((entry) => ({
          path: entry.path,
          name: entry.file.name,
          size: entry.file.size,
          kind: fileKind(entry.file.name),
        }))
        .sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(path: string): Promise<File> {
      const entry = entries.find((item) => item.path === path);
      if (!entry) {
        throw new AudioLensError("FILE_TOO_LARGE", `回退工作区中不存在文件：${path}`);
      }
      return entry.file;
    },
    async writeFile(): Promise<void> {
      throw new AudioLensError("WORKSPACE_WRITE_UNSUPPORTED", "回退路径不支持写入，请选择工作区目录");
    },
    async createOutputDirectory(): Promise<void> {
      throw new AudioLensError("WORKSPACE_WRITE_UNSUPPORTED", "回退路径不支持创建输出目录");
    },
    async exists(): Promise<boolean> {
      return false;
    },
  };
}

/**
 * 从 input 元素读取文件。
 *
 * @param input 文件输入
 * @returns 文件列表
 */
export function filesFromInput(input: HTMLInputElement): File[] {
  return input.files ? Array.from(input.files) : [];
}

/**
 * 从拖拽事件读取文件。
 *
 * @param event 拖拽事件
 * @returns 文件列表
 */
export function filesFromDrop(event: DragEvent): File[] {
  if (!event.dataTransfer) {
    return [];
  }
  return Array.from(event.dataTransfer.files);
}
