/**
 * 工作区批量处理：解码 → 测量 → 诊断 → 处理 → 导出 WAV → 写入输出目录。
 *
 * 串行执行、逐个释放；单文件失败不阻塞整批；不覆盖原文件。
 */
import { AudioLensError, toAudioLensError } from "../../core/errors";
import { diagnose } from "../../core/diagnose/index";
import { buildWavExport } from "../../core/export/wav";
import { measure } from "../../core/measure/index";
import type { MeasurementResult } from "../../core/measure/types";
import { buildPresetState, getBuiltInPreset, type PresetIntensity } from "../../core/params/builtin-presets";
import { deriveParamsFromDiagnosis } from "../../core/params/auto-params";
import { createDefaultState } from "../../core/params/defaults";
import type { ParamState } from "../../core/params/types";
import { buildProductChainOptions } from "../../core/process/product-options";
import { processProduct } from "../../core/process/product-chain";
import type { ProcessResult } from "../../core/process/types";
import { createDecodedAudio, decodeAudioFile, type DecodedAudio } from "../audio-decode";
import type { WorkspaceFile, WorkspaceHandle } from "./types";

/** 批量任务选项。 */
export interface BatchOptions {
  /** 工作区句柄。 */
  readonly handle: WorkspaceHandle;
  /** 文件列表。 */
  readonly files: readonly WorkspaceFile[];
  /** 输出目录（相对根目录）。 */
  readonly outputDir: string;
  /** 基准参数；默认参数会在每个文件上复用。 */
  readonly params?: ParamState;
  /** 内置预设 ID；提供时每个文件使用预设参数。 */
  readonly presetId?: string;
  /** 预设强度。 */
  readonly presetIntensity?: PresetIntensity;
  /** 是否启用诊断驱动参数（默认 true；预设优先生效）。 */
  readonly diagnosisDriven?: boolean;
  /** 中止信号；处理中可取消。 */
  readonly signal?: AbortSignal;
  /** 进度回调。 */
  readonly onProgress?: (info: BatchProgress) => void;
  /** 单文件完成回调。 */
  readonly onFileResult?: (result: BatchFileResult) => void;
  /** 回退下载（不支持目录写入时逐文件下载）。 */
  readonly onFallbackDownload?: (fileName: string, blob: Blob) => void;
  /** 注入解码（测试）。 */
  readonly decode?: (file: File) => Promise<DecodedAudio>;
  /** 注入测量（测试或 Worker）。 */
  readonly measure?: (samples: readonly Float32Array[], sampleRate: number) => Promise<MeasurementResult>;
  /** 注入处理（测试或 Worker）；必须响应中止信号。 */
  readonly process?: (
    samples: readonly Float32Array[],
    sampleRate: number,
    params: ParamState,
    signal?: AbortSignal,
  ) => Promise<ProcessResult>;
}

/** 进度。 */
export interface BatchProgress {
  /** 当前序号（0 起）。 */
  readonly index: number;
  /** 总数。 */
  readonly total: number;
  /** 文件路径。 */
  readonly path: string;
  /** 阶段。 */
  readonly stage: "decode" | "measure" | "process" | "write";
}

/** 单文件结果。 */
export interface BatchFileResult {
  /** 输入路径。 */
  readonly path: string;
  /** 输出路径；失败为 null。 */
  readonly outputPath: string | null;
  /** 是否成功。 */
  readonly ok: boolean;
  /** 状态。 */
  readonly status: "processed" | "skipped" | "failed" | "cancelled";
  /** 错误码。 */
  readonly errorCode: string | null;
  /** 错误信息。 */
  readonly errorMessage: string | null;
  /** 诊断问题数。 */
  readonly findingCount: number | null;
  /** 该文件使用的参数来源说明。 */
  readonly paramsNote: string | null;
}

/** 批量汇总。 */
export interface BatchSummary {
  /** 总数。 */
  readonly total: number;
  /** 成功数。 */
  readonly processed: number;
  /** 失败数。 */
  readonly failed: number;
  /** 跳过数。 */
  readonly skipped: number;
  /** 是否被取消。 */
  readonly cancelled: boolean;
  /** 逐文件结果。 */
  readonly results: readonly BatchFileResult[];
}

/**
 * 校验输出目录。
 *
 * @param outputDir 目录
 * @throws AudioLensError 非法目录
 */
function assertOutputDir(outputDir: string): string {
  const trimmed = outputDir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed === "." || trimmed === ".." || trimmed.includes("../")) {
    throw new AudioLensError("WORKSPACE_WRITE_UNSUPPORTED", "输出目录必须是非空的相对目录");
  }
  return trimmed;
}

/**
 * 解码工作区音频：浏览器可解码的格式交给 AudioContext。
 *
 * @param file 文件
 * @returns 解码结果
 * @throws AudioLensError 解码失败
 */
async function decodeWorkspaceFile(file: File): Promise<DecodedAudio> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".wav") || lower.endsWith(".mp3") || lower.endsWith(".m4a") || lower.endsWith(".mp4")) {
    return decodeAudioFile(file);
  }
  if (typeof AudioContext === "undefined") {
    throw new AudioLensError("DECODE_FAILED", "当前环境不支持解码该格式");
  }
  const context = new AudioContext();
  try {
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    const channels: Float32Array[] = [];
    for (let channel = 0; channel < Math.min(2, buffer.numberOfChannels); channel += 1) {
      channels.push(buffer.getChannelData(channel).slice());
    }
    if (channels.length === 0 || channels.length > 2) {
      throw new AudioLensError("UNSUPPORTED_FORMAT", `不支持的声道数：${buffer.numberOfChannels}`);
    }
    return createDecodedAudio(channels, buffer.sampleRate, file.name);
  } catch (error) {
    throw toAudioLensError(error, "DECODE_FAILED");
  } finally {
    void context.close();
  }
}

/**
 * 生成不冲突的输出路径：已存在或本次已使用时追加序号。
 *
 * @param handle 工作区句柄
 * @param outputDir 输出目录
 * @param fileName 文件名
 * @param used 本次已使用路径（小写）
 * @returns 输出路径
 */
async function uniqueOutputPath(
  handle: WorkspaceHandle,
  outputDir: string,
  fileName: string,
  used: Set<string>,
): Promise<string> {
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const extension = dot > 0 ? fileName.slice(dot) : "";
  for (let index = 1; index <= 100; index += 1) {
    const candidate = index === 1 ? `${outputDir}/${fileName}` : `${outputDir}/${stem}-${index}${extension}`;
    const key = candidate.toLowerCase();
    if (used.has(key)) {
      continue;
    }
    if (handle.exists && (await handle.exists(candidate))) {
      continue;
    }
    used.add(key);
    return candidate;
  }
  throw new AudioLensError("WORKSPACE_WRITE_UNSUPPORTED", "同名输出过多，无法生成唯一文件名");
}

/**
 * 运行批量处理。
 *
 * @param options 选项
 * @returns 汇总
 * @throws AudioLensError 输出目录非法
 */
export async function runWorkspaceBatch(options: BatchOptions): Promise<BatchSummary> {
  const outputDir = assertOutputDir(options.outputDir);
  const baseParams = options.params ?? createDefaultState();
  const diagnosisDriven = options.diagnosisDriven !== false;
  const preset = options.presetId ? getBuiltInPreset(options.presetId) : null;
  if (options.presetId && !preset) {
    throw new AudioLensError("PRESET_INVALID", `未知内置预设：${options.presetId}`);
  }
  const decode = options.decode ?? decodeWorkspaceFile;
  const measureFn = options.measure ?? (async (samples, sampleRate) => measure(samples, sampleRate));
  const processFn =
    options.process ??
    ((samples, sampleRate, params, signal) =>
      processProduct(
        samples,
        sampleRate,
        params,
        buildProductChainOptions(params, samples, sampleRate, { ...(signal ? { signal } : {}) }),
      ));
  const results: BatchFileResult[] = [];
  const usedOutputs = new Set<string>();
  let processed = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = false;
  const total = options.files.length;
  for (let index = 0; index < total; index += 1) {
    const file = options.files[index];
    if (!file) {
      continue;
    }
    if (options.signal?.aborted) {
      cancelled = true;
      const result: BatchFileResult = {
        path: file.path,
        outputPath: null,
        ok: false,
        status: "cancelled",
        errorCode: "PROCESS_ABORTED",
        errorMessage: "已取消",
        findingCount: null,
        paramsNote: null,
      };
      results.push(result);
      options.onFileResult?.(result);
      skipped += 1;
      continue;
    }
    if (file.kind !== "audio") {
      const result: BatchFileResult = {
        path: file.path,
        outputPath: null,
        ok: false,
        status: "skipped",
        errorCode: "UNSUPPORTED_FORMAT",
        errorMessage: "仅处理音频文件",
        findingCount: null,
        paramsNote: null,
      };
      results.push(result);
      options.onFileResult?.(result);
      skipped += 1;
      continue;
    }
    const fail = (error: unknown): BatchFileResult => {
      const wrapped = toAudioLensError(error, "DECODE_FAILED");
      const aborted = wrapped.code === "PROCESS_ABORTED" || options.signal?.aborted === true;
      const result: BatchFileResult = {
        path: file.path,
        outputPath: null,
        ok: false,
        status: aborted ? "cancelled" : "failed",
        errorCode: wrapped.code,
        errorMessage: wrapped.message,
        findingCount: null,
        paramsNote: null,
      };
      results.push(result);
      options.onFileResult?.(result);
      if (aborted) {
        cancelled = true;
      } else {
        failed += 1;
      }
      return result;
    };
    try {
      options.onProgress?.({ index, total, path: file.path, stage: "decode" });
      const source = await options.handle.readFile(file.path);
      const decoded = await decode(source);
      if (options.signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "已取消");
      }
      options.onProgress?.({ index, total, path: file.path, stage: "measure" });
      const measurement = await measureFn(decoded.samples, decoded.sampleRate);
      const report = diagnose(measurement);
      let fileParams = baseParams;
      let paramsNote = "默认参数";
      if (preset) {
        fileParams = buildPresetState(preset, options.presetIntensity ?? "standard", baseParams).state;
        paramsNote = `内置预设：${preset.name}`;
      } else if (diagnosisDriven) {
        const derived = deriveParamsFromDiagnosis(report, baseParams);
        fileParams = derived.state;
        paramsNote = derived.note;
      }
      if (options.signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "已取消");
      }
      options.onProgress?.({ index, total, path: file.path, stage: "process" });
      const result = await processFn(decoded.samples, decoded.sampleRate, fileParams, options.signal);
      if (options.signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "已取消");
      }
      const exported = buildWavExport(result, fileParams, file.name);
      const outputPath = await uniqueOutputPath(options.handle, outputDir, exported.fileName, usedOutputs);
      if (outputPath.toLowerCase() === file.path.toLowerCase()) {
        throw new AudioLensError("WORKSPACE_WRITE_UNSUPPORTED", "输出路径不能覆盖原文件");
      }
      options.onProgress?.({ index, total, path: file.path, stage: "write" });
      const buffer = exported.bytes.buffer.slice(
        exported.bytes.byteOffset,
        exported.bytes.byteOffset + exported.bytes.byteLength,
      ) as ArrayBuffer;
      const blob = new Blob([buffer], { type: "audio/wav" });
      let writtenPath: string | null = outputPath;
      try {
        await options.handle.writeFile(outputPath, blob);
      } catch (writeError) {
        if (
          writeError instanceof AudioLensError &&
          writeError.code === "WORKSPACE_WRITE_UNSUPPORTED" &&
          options.onFallbackDownload
        ) {
          options.onFallbackDownload(exported.fileName, blob);
          writtenPath = null;
        } else {
          throw writeError;
        }
      }
      const success: BatchFileResult = {
        path: file.path,
        outputPath: writtenPath,
        ok: true,
        status: "processed",
        errorCode: null,
        errorMessage: writtenPath === null ? "已回退为逐文件下载" : null,
        findingCount: report.findings.length,
        paramsNote,
      };
      results.push(success);
      options.onFileResult?.(success);
      processed += 1;
    } catch (error) {
      fail(error);
      if (cancelled) {
        break;
      }
    }
  }
  return { total, processed, failed, skipped, cancelled, results };
}
