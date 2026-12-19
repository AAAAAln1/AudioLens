// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createFallbackWorkspace } from "../../../src/app/workspace/fallback";
import { isFileSystemAccessSupported, openWorkspaceDirectory } from "../../../src/app/workspace/fs-access";
import { fileKind, workspaceStats } from "../../../src/app/workspace/types";
import { AudioLensError } from "../../../src/core/errors";

/**
 * 构造文件句柄。
 *
 * @param name 名称
 * @param content 内容
 * @returns 句柄
 */
function fileHandle(name: string, content: string) {
  let written = false;
  return {
    kind: "file" as const,
    name,
    getFile: async () => new File([content], name),
    createWritable: async () => ({
      write: async () => {
        written = true;
      },
      close: async () => undefined,
    }),
    wasWritten: () => written,
  };
}

/**
 * 构造目录句柄。
 *
 * @param name 名称
 * @param files 文件表
 * @param directories 子目录表
 * @returns 句柄
 */
function directoryHandle(
  name: string,
  files: Record<string, ReturnType<typeof fileHandle>> = {},
  directories: Record<string, unknown> = {},
) {
  return {
    kind: "directory" as const,
    name,
    async *values() {
      yield* Object.values(files);
      yield* Object.values(directories);
    },
    getFileHandle: async (fileName: string, options?: { create?: boolean }) => {
      const existing = files[fileName];
      if (existing) {
        return existing;
      }
      if (options?.create) {
        const created = fileHandle(fileName, "");
        files[fileName] = created;
        return created;
      }
      throw new Error("not found");
    },
    getDirectoryHandle: async (directoryName: string, options?: { create?: boolean }) => {
      const existing = directories[directoryName];
      if (existing) {
        return existing;
      }
      if (options?.create) {
        const created = directoryHandle(directoryName);
        directories[directoryName] = created;
        return created;
      }
      throw new Error("not found");
    },
  };
}

describe("工作区类型与回退", () => {
  it("文件类型与统计正确", () => {
    expect(fileKind("a.WAV")).toBe("audio");
    expect(fileKind("b.mp4")).toBe("video");
    expect(fileKind("c.txt")).toBe("other");
    const stats = workspaceStats([
      { path: "a.wav", name: "a.wav", size: 10, kind: "audio" },
      { path: "b.mp4", name: "b.mp4", size: 20, kind: "video" },
      { path: "c.txt", name: "c.txt", size: 5, kind: "other" },
    ]);
    expect(stats).toEqual({ fileCount: 3, totalBytes: 35, supportedCount: 2 });
  });

  it("回退工作区可列出与读取，写入被拒绝", async () => {
    const workspace = createFallbackWorkspace([new File(["x"], "classroom.wav"), new File(["y"], "video.mp4")]);
    const files = await workspace.listFiles();
    expect(files.map((file) => file.name)).toEqual(["classroom.wav", "video.mp4"]);
    const file = await workspace.readFile("classroom.wav");
    expect(file.name).toBe("classroom.wav");
    await expect(workspace.writeFile("out.wav", new Blob())).rejects.toThrow();
    await expect(workspace.createOutputDirectory("out")).rejects.toThrow();
    await expect(workspace.readFile("missing.wav")).rejects.toThrow();
  });
});

describe("File System Access 适配", () => {
  it("不支持时返回 WORKSPACE_UNAVAILABLE", async () => {
    const original = (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    expect(isFileSystemAccessSupported()).toBe(false);
    await expect(openWorkspaceDirectory()).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
    if (original) {
      (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker = original;
    }
  });

  it("目录层级过深返回 WORKSPACE_TOO_LARGE", async () => {
    let root = directoryHandle("leaf", { "a.wav": fileHandle("a.wav", "x") });
    for (let depth = 0; depth < 34; depth += 1) {
      root = directoryHandle(`d${depth}`, {}, { child: root });
    }
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => root;
    const workspace = await openWorkspaceDirectory();
    await expect(workspace.listFiles()).rejects.toMatchObject({ code: "WORKSPACE_TOO_LARGE" });
  });

  it("权限拒绝返回 WORKSPACE_PERMISSION_DENIED", async () => {
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => {
      throw new Error("denied");
    };
    await expect(openWorkspaceDirectory()).rejects.toMatchObject({ code: "WORKSPACE_PERMISSION_DENIED" });
  });

  it("目录枚举、读取、写入与创建输出目录", async () => {
    const subFile = fileHandle("voice.mp3", "voice");
    const subDir = directoryHandle("sub", { "voice.mp3": subFile });
    const root = directoryHandle("session", { "classroom.wav": fileHandle("classroom.wav", "audio") }, { sub: subDir });
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => root;
    const workspace = await openWorkspaceDirectory();
    expect(workspace.rootName).toBe("session");
    const files = await workspace.listFiles();
    expect(files.map((file) => file.path)).toEqual(["classroom.wav", "sub/voice.mp3"]);
    const file = await workspace.readFile("sub/voice.mp3");
    expect(file.name).toBe("voice.mp3");
    await workspace.writeFile("output/result.wav", new Blob(["data"]));
    await workspace.createOutputDirectory("output");
    await expect(workspace.readFile("../secret.wav")).rejects.toBeInstanceOf(AudioLensError);
    await expect(workspace.writeFile("/abs.wav", new Blob())).rejects.toBeInstanceOf(AudioLensError);
  });
});
