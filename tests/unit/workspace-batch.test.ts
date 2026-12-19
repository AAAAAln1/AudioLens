import { afterEach, describe, expect, it, vi } from "vitest";
import { runWorkspaceBatch } from "../../src/app/workspace/batch";
import { createFallbackWorkspace } from "../../src/app/workspace/fallback";
import type { WorkspaceFile, WorkspaceHandle } from "../../src/app/workspace/types";
import { createDefaultState } from "../../src/core/params/defaults";
import type { ParamState } from "../../src/core/params/types";
import type { DecodedAudio } from "../../src/app/audio-decode";
import type { ProcessResult } from "../../src/core/process/types";
import { AudioLensError } from "../../src/core/errors";
import { measurementFixture } from "./agent/measurement-fixture";

/**
 * 内存工作区。
 */
class MemoryWorkspace implements WorkspaceHandle {
  readonly rootName = "memory";
  readonly written = new Map<string, Blob>();
  readonly directories: string[] = [];
  readonly existing = new Set<string>();

  /**
   * @param files 文件
   */
  constructor(private readonly files: ReadonlyMap<string, File>) {}

  /**
   * 判断路径是否存在。
   *
   * @param path 路径
   * @returns 是否存在
   */
  async exists(path: string): Promise<boolean> {
    return this.existing.has(path);
  }

  /**
   * 列出文件。
   *
   * @returns 文件
   */
  async listFiles(): Promise<WorkspaceFile[]> {
    return Array.from(this.files.entries()).map(([path, file]) => ({
      path,
      name: file.name,
      size: file.size,
      kind: path.endsWith(".mp4") ? "video" : "audio",
    }));
  }

  /**
   * 读取文件。
   *
   * @param path 路径
   * @returns 文件
   */
  async readFile(path: string): Promise<File> {
    const file = this.files.get(path);
    if (!file) {
      throw new Error(`missing ${path}`);
    }
    return file;
  }

  /**
   * 写入。
   *
   * @param path 路径
   * @param data 数据
   */
  async writeFile(path: string, data: Blob): Promise<void> {
    this.written.set(path, data);
  }

  /**
   * 创建目录。
   *
   * @param name 名称
   */
  async createOutputDirectory(name: string): Promise<void> {
    this.directories.push(name);
  }
}

/**
 * 构造文件列表。
 *
 * @returns 文件
 */
function workspaceFiles(): WorkspaceFile[] {
  return [
    { path: "a.wav", name: "a.wav", size: 8, kind: "audio" },
    { path: "b.wav", name: "b.wav", size: 8, kind: "audio" },
    { path: "c.mp4", name: "c.mp4", size: 8, kind: "video" },
  ];
}

/**
 * 构造解码结果。
 *
 * @returns 音频
 */
function decoded(): DecodedAudio {
  const channel = new Float32Array(480);
  return { sampleRate: 48000, channels: 2, samplesPerChannel: 480, samples: [channel, channel.slice()] };
}

/**
 * 构造处理结果。
 *
 * @returns 结果
 */
function result(): ProcessResult {
  return {
    samples: [new Float32Array(480), new Float32Array(480)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurementFixture({ samplesPerChannel: 480 }),
    metricsAfter: measurementFixture({ samplesPerChannel: 480 }),
    warnings: [],
    deterministicFingerprint: "batch-fp",
  };
}

/**
 * 伪造 AudioContext：只覆盖工作区解码用到的接口。
 */
class FakeAudioContext {
  static channels = 2;
  static fail = false;

  /**
   * 解码。
   *
   * @returns 音频缓冲
   */
  async decodeAudioData(): Promise<{
    numberOfChannels: number;
    sampleRate: number;
    getChannelData: (index: number) => Float32Array;
  }> {
    if (FakeAudioContext.fail) {
      throw new Error("decode failed");
    }
    return {
      numberOfChannels: FakeAudioContext.channels,
      sampleRate: 44100,
      getChannelData: (index: number) => new Float32Array(256).fill(index + 1),
    };
  }

  /**
   * 关闭。
   *
   * @returns 完成
   */
  async close(): Promise<void> {
    return Promise.resolve();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeAudioContext.channels = 2;
  FakeAudioContext.fail = false;
});

describe("工作区批量处理", () => {
  it("串行处理音频、跳过视频并写入输出目录", async () => {
    const files = new Map<string, File>([
      ["a.wav", new File([new Uint8Array(8)], "a.wav")],
      ["b.wav", new File([new Uint8Array(8)], "b.wav")],
      ["c.mp4", new File([new Uint8Array(8)], "c.mp4")],
    ]);
    const handle = new MemoryWorkspace(files);
    const progress: string[] = [];
    const summary = await runWorkspaceBatch({
      handle,
      files: workspaceFiles(),
      outputDir: "out",
      params: createDefaultState(),
      decode: async () => decoded(),
      process: async () => result(),
      onProgress: (info) => progress.push(`${info.path}:${info.stage}`),
    });
    expect(summary.processed).toBe(2);
    expect(summary.skipped).toBe(1);
    expect(summary.failed).toBe(0);
    expect(handle.written.has("out/a-audiolens.wav")).toBe(true);
    expect(handle.written.has("out/b-audiolens.wav")).toBe(true);
    expect(progress).toContain("a.wav:decode");
    expect(progress).toContain("a.wav:write");
    expect(files.get("a.wav")?.name).toBe("a.wav");
  });

  it("回退工作区不支持写入时逐文件下载", async () => {
    const fallback = createFallbackWorkspace([
      new File([new Uint8Array(8)], "a.wav"),
      new File([new Uint8Array(8)], "b.wav"),
    ]);
    const downloads: string[] = [];
    const summary = await runWorkspaceBatch({
      handle: fallback,
      files: workspaceFiles().slice(0, 2),
      outputDir: "out",
      decode: async () => decoded(),
      process: async () => result(),
      onFallbackDownload: (name) => downloads.push(name),
    });
    expect(summary.processed).toBe(2);
    expect(downloads).toEqual(["a-audiolens.wav", "b-audiolens.wav"]);
    expect(summary.results.every((entry) => entry.outputPath === null)).toBe(true);
  });

  it("单文件失败不阻塞整批", async () => {
    const handle = new MemoryWorkspace(
      new Map([
        ["a.wav", new File([new Uint8Array(8)], "a.wav")],
        ["b.wav", new File([new Uint8Array(8)], "b.wav")],
      ]),
    );
    const summary = await runWorkspaceBatch({
      handle,
      files: workspaceFiles().slice(0, 2),
      outputDir: "out",
      decode: async (file) => {
        if (file.name === "a.wav") {
          throw new Error("解码失败");
        }
        return decoded();
      },
      process: async () => result(),
    });
    expect(summary.failed).toBe(1);
    expect(summary.processed).toBe(1);
    expect(summary.results[0]?.errorCode).toBe("DECODE_FAILED");
    expect(handle.written.has("out/b-audiolens.wav")).toBe(true);
  });

  it("取消后不继续处理", async () => {
    const controller = new AbortController();
    controller.abort();
    const handle = new MemoryWorkspace(new Map([["a.wav", new File([new Uint8Array(8)], "a.wav")]]));
    const decode = vi.fn(async () => decoded());
    const summary = await runWorkspaceBatch({
      handle,
      files: workspaceFiles().slice(0, 1),
      outputDir: "out",
      signal: controller.signal,
      decode,
      process: async () => result(),
    });
    expect(summary.cancelled).toBe(true);
    expect(summary.skipped).toBe(1);
    expect(decode).not.toHaveBeenCalled();
  });

  it("非法输出目录被拒绝", async () => {
    const handle = new MemoryWorkspace(new Map());
    await expect(
      runWorkspaceBatch({ handle, files: [], outputDir: "..", decode: async () => decoded() }),
    ).rejects.toThrow();
  });

  it("诊断驱动参数可解释，预设优先生效", async () => {
    const handle = new MemoryWorkspace(new Map([["a.wav", new File([new Uint8Array(8)], "a.wav")]]));
    const captured: ParamState[] = [];
    const summary = await runWorkspaceBatch({
      handle,
      files: workspaceFiles().slice(0, 1),
      outputDir: "out",
      decode: async () => decoded(),
      measure: async () => measurementFixture({ mudDb: 24, harshDb: 18, samplesPerChannel: 480 }),
      process: async (_samples, _rate, params) => {
        captured.push(params);
        return result();
      },
    });
    expect(summary.processed).toBe(1);
    expect(summary.results[0]?.paramsNote).toContain("诊断驱动");
    expect(captured[0]?.["eq.enabled"]?.value).toBe(true);
    expect(captured[0]?.["deEsser.enabled"]?.value).toBe(true);

    const presetHandle = new MemoryWorkspace(new Map([["a.wav", new File([new Uint8Array(8)], "a.wav")]]));
    const presetCaptured: ParamState[] = [];
    const presetSummary = await runWorkspaceBatch({
      handle: presetHandle,
      files: workspaceFiles().slice(0, 1),
      outputDir: "out",
      presetId: "general-enhance",
      presetIntensity: "strong",
      decode: async () => decoded(),
      process: async (_samples, _rate, params) => {
        presetCaptured.push(params);
        return result();
      },
    });
    expect(presetSummary.results[0]?.paramsNote).toContain("内置预设");
    expect(presetCaptured[0]?.["loudness.targetLufs"]?.value).toBe(-16);
  });

  it("处理中可取消：信号传入 process 并标记 cancelled", async () => {
    const controller = new AbortController();
    const handle = new MemoryWorkspace(
      new Map([
        ["a.wav", new File([new Uint8Array(8)], "a.wav")],
        ["b.wav", new File([new Uint8Array(8)], "b.wav")],
      ]),
    );
    const seenSignals: (AbortSignal | undefined)[] = [];
    const pending = runWorkspaceBatch({
      handle,
      files: workspaceFiles().slice(0, 2),
      outputDir: "out",
      signal: controller.signal,
      decode: async () => decoded(),
      process: (_samples, _rate, _params, signal) => {
        seenSignals.push(signal);
        return new Promise<ProcessResult>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new AudioLensError("PROCESS_ABORTED", "处理已中止")));
          setTimeout(() => controller.abort(), 5);
        });
      },
    });
    const summary = await pending;
    expect(seenSignals[0]).toBe(controller.signal);
    expect(summary.cancelled).toBe(true);
    expect(summary.results[0]?.status).toBe("cancelled");
    expect(summary.results).toHaveLength(1);
  });

  it("同名输出已存在时自动追加序号", async () => {
    const handle = new MemoryWorkspace(new Map([["a.wav", new File([new Uint8Array(8)], "a.wav")]]));
    handle.existing.add("out/a-audiolens.wav");
    const summary = await runWorkspaceBatch({
      handle,
      files: workspaceFiles().slice(0, 1),
      outputDir: "out",
      decode: async () => decoded(),
      process: async () => result(),
    });
    expect(summary.results[0]?.outputPath).toBe("out/a-audiolens-2.wav");
    expect(handle.written.has("out/a-audiolens-2.wav")).toBe(true);
  });

  it("未知内置预设被拒绝", async () => {
    const handle = new MemoryWorkspace(new Map());
    await expect(
      runWorkspaceBatch({
        handle,
        files: [],
        outputDir: "out",
        presetId: "missing-preset",
        decode: async () => decoded(),
      }),
    ).rejects.toMatchObject({ code: "PRESET_INVALID" });
  });

  it("输出路径等于输入路径时拒绝写入", async () => {
    const handle = new MemoryWorkspace(new Map([["out/a-audiolens.wav", new File([new Uint8Array(8)], "a.wav")]]));
    const summary = await runWorkspaceBatch({
      handle,
      files: [{ path: "out/a-audiolens.wav", name: "a.wav", size: 8, kind: "audio" }],
      outputDir: "out",
      decode: async () => decoded(),
      process: async () => result(),
    });
    expect(summary.failed).toBe(1);
    expect(summary.results[0]?.errorCode).toBe("WORKSPACE_WRITE_UNSUPPORTED");
    expect(handle.written.size).toBe(0);
  });

  it("同名输出耗尽序号时失败", async () => {
    const handle = new MemoryWorkspace(new Map([["a.wav", new File([new Uint8Array(8)], "a.wav")]]));
    handle.existing.add("out/a-audiolens.wav");
    for (let index = 2; index <= 100; index += 1) {
      handle.existing.add(`out/a-audiolens-${index}.wav`);
    }
    const summary = await runWorkspaceBatch({
      handle,
      files: workspaceFiles().slice(0, 1),
      outputDir: "out",
      decode: async () => decoded(),
      process: async () => result(),
    });
    expect(summary.failed).toBe(1);
    expect(summary.results[0]?.errorCode).toBe("WORKSPACE_WRITE_UNSUPPORTED");
  });

  it("非 WAV 且无 AudioContext 时解码失败", async () => {
    const handle = new MemoryWorkspace(new Map([["x.flac", new File([new Uint8Array(8)], "x.flac")]]));
    const summary = await runWorkspaceBatch({
      handle,
      files: [{ path: "x.flac", name: "x.flac", size: 8, kind: "audio" }],
      outputDir: "out",
      measure: async () => measurementFixture({ samplesPerChannel: 256 }),
      process: async () => result(),
    });
    expect(summary.failed).toBe(1);
    expect(summary.results[0]?.errorCode).toBe("DECODE_FAILED");
  });

  it("非 WAV 通过 AudioContext 解码并处理", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const handle = new MemoryWorkspace(new Map([["x.flac", new File([new Uint8Array(8)], "x.flac")]]));
    const summary = await runWorkspaceBatch({
      handle,
      files: [{ path: "x.flac", name: "x.flac", size: 8, kind: "audio" }],
      outputDir: "out",
      measure: async () => measurementFixture({ samplesPerChannel: 256 }),
      process: async () => result(),
    });
    expect(summary.processed).toBe(1);
    expect(handle.written.has("out/x-audiolens.wav")).toBe(true);
  });

  it("AudioContext 解码零声道时报不支持", async () => {
    FakeAudioContext.channels = 0;
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const handle = new MemoryWorkspace(new Map([["x.flac", new File([new Uint8Array(8)], "x.flac")]]));
    const summary = await runWorkspaceBatch({
      handle,
      files: [{ path: "x.flac", name: "x.flac", size: 8, kind: "audio" }],
      outputDir: "out",
      measure: async () => measurementFixture({ samplesPerChannel: 256 }),
      process: async () => result(),
    });
    expect(summary.failed).toBe(1);
    expect(summary.results[0]?.errorCode).toBe("UNSUPPORTED_FORMAT");
  });

  it("AudioContext 解码抛错时转为 DECODE_FAILED", async () => {
    FakeAudioContext.fail = true;
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const handle = new MemoryWorkspace(new Map([["x.flac", new File([new Uint8Array(8)], "x.flac")]]));
    const summary = await runWorkspaceBatch({
      handle,
      files: [{ path: "x.flac", name: "x.flac", size: 8, kind: "audio" }],
      outputDir: "out",
      measure: async () => measurementFixture({ samplesPerChannel: 256 }),
      process: async () => result(),
    });
    expect(summary.failed).toBe(1);
    expect(summary.results[0]?.errorCode).toBe("DECODE_FAILED");
  });
});
