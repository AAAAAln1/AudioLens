/**
 * Studio 片段渲染与核验：从同一冻结基线与同一份未处理 PCM 渲染候选。
 *
 * - 上下文前后各最多 2 秒；冲刷后按坐标裁回可听窗；原缓冲不被修改。
 * - 使用正式处理参数（不走 toPreviewParams）；metricsBefore 只来自实际送入的带上下文 PCM。
 * - 只在最终可听窗重新测前后响度、峰值与目标，分别保存片段与整曲读数。
 * - 硬失败撤下候选；等响只作用监听增益，不写回参数。
 */
import type { AudioSource } from "../../audio/AudioSource";
import type { MeasurementResult } from "../../measure/types";
import type { ParamState } from "../../params/types";
import type { ProcessChain } from "../../process/chain-profile";
import type { ProcessResult } from "../../process/types";
import {
  diffEffective,
  hasNonFinite,
  maxPcmDiff,
  metricDelta,
  metricSummary,
  paramsFingerprint,
  pcmEquals,
  protectedViolations,
  stableSerialize,
  type CandidateSummary,
  type MetricSummary,
} from "./candidates";
import { contextRange, readExact, trimContext, type ClipWindow } from "./clip";
import { computeMonitorGains, dbToLinear, protectionGainDb, verifyMatched, type LoudnessReading } from "./loudness";

/** 已准备的片段 PCM 与测量。 */
export interface PreparedClipPcm {
  readonly clip: ClipWindow;
  readonly contextStart: number;
  readonly contextEnd: number;
  readonly contextSamples: readonly Float32Array[];
  readonly drySamples: readonly Float32Array[];
  readonly contextMetrics: MeasurementResult;
  readonly dryMetrics: MeasurementResult;
  readonly measurementVersion: string;
}

/** 渲染依赖（可注入测试）。 */
export interface PreviewRenderDeps {
  readonly process: (
    samples: readonly Float32Array[],
    sampleRate: number,
    params: ParamState,
    options: {
      readonly signal?: AbortSignal;
      readonly metricsBefore?: MeasurementResult;
      readonly onProgress?: (info: {
        readonly stageName: string;
        readonly completedStages: number;
        readonly totalStages: number;
      }) => void;
    },
  ) => Promise<ProcessResult>;
  readonly measure: (samples: readonly Float32Array[], sampleRate: number) => Promise<MeasurementResult>;
}

/** 渲染器版本标识。 */
export const PREVIEW_RENDERER_VERSION = "preview-v1";

/** 渲染请求。 */
export interface RenderRequest {
  readonly id: string;
  readonly parentId: string | null;
  readonly source: CandidateSummary["source"];
  readonly target: string;
  readonly protections: readonly string[];
  readonly patch: Readonly<Record<string, unknown>>;
  readonly base: ParamState;
  readonly effective: ParamState;
}

/** 候选渲染结果（含仅内存保存的 PCM）。 */
export interface RenderedCandidate {
  readonly summary: CandidateSummary;
  /** 可听窗处理后 PCM（失败时为 null）。 */
  readonly pcm: readonly Float32Array[] | null;
  /** 输出窗口指纹（失败时为 null）。 */
  readonly pcmFingerprintValue: string | null;
}

/**
 * 读取片段上下文与实际可听窗，并分别测量。
 *
 * @param source 原始音频来源（只读）
 * @param clip 片段快照
 * @param deps 渲染依赖
 * @param signal 取消信号
 * @returns 准备好的 PCM 与测量
 */
export async function prepareClipPcm(
  source: AudioSource,
  clip: ClipWindow,
  deps: Pick<PreviewRenderDeps, "measure">,
  signal?: AbortSignal,
): Promise<PreparedClipPcm> {
  if (
    !source ||
    source.meta.sampleRate !== clip.sampleRate ||
    source.meta.channels !== clip.channels ||
    clip.start < 0 ||
    clip.end > source.meta.totalSamples ||
    clip.end <= clip.start
  ) {
    throw Object.assign(new Error("源与片段不匹配或已失效"), { code: "CLIP_SOURCE_CHANGED" });
  }
  const range = contextRange(clip, source.meta.totalSamples);
  const count = range.end - range.start;
  const read = await readExact((start, length) => source.read(start, length), range.start, count, signal);
  if (read.eof || read.samples.length !== clip.channels || (read.samples[0]?.length ?? 0) !== count) {
    throw Object.assign(new Error("读取音频片段失败"), { code: "CLIP_READ_FAILED" });
  }
  if (hasNonFinite(read.samples)) {
    throw Object.assign(new Error("音频片段包含非有限采样"), { code: "CLIP_NON_FINITE" });
  }
  const drySamples = read.samples.map((channel) => channel.subarray(clip.start - range.start, clip.end - range.start));
  if ((drySamples[0]?.length ?? 0) !== clip.end - clip.start) {
    throw Object.assign(new Error("片段裁切长度不一致"), { code: "CLIP_LENGTH_MISMATCH" });
  }
  const [contextMetrics, dryMetrics] = await Promise.all([
    deps.measure(read.samples, clip.sampleRate),
    deps.measure(drySamples, clip.sampleRate),
  ]);
  if (signal?.aborted) {
    throw Object.assign(new Error("渲染已取消"), { code: "PROCESS_ABORTED" });
  }
  return {
    clip,
    contextStart: range.start,
    contextEnd: range.end,
    contextSamples: read.samples,
    drySamples,
    contextMetrics,
    dryMetrics,
    measurementVersion: `${clip.sampleRate}:${clip.channels}:${stableSerialize(metricSummary(dryMetrics))}`,
  };
}

function failed(
  request: RenderRequest,
  clipId: string,
  _baseFingerprint: string,
  code: string,
  message: string,
  base: ParamState,
): RenderedCandidate {
  return {
    summary: {
      id: request.id,
      parentId: request.parentId,
      source: request.source,
      target: request.target,
      protections: request.protections,
      patch: request.patch,
      effectiveChanges: diffEffective(base, request.effective),
      paramsFingerprint: paramsFingerprint(request.effective),
      clipId,
      rendererVersion: PREVIEW_RENDERER_VERSION,
      monitorGainDb: null,
      equalLoudness: false,
      status: "failed",
      failureCode: code,
      failureMessage: message,
      remeasure: null,
    },
    pcm: null,
    pcmFingerprintValue: null,
  };
}

/**
 * 渲染单个候选并核验。
 *
 * @param prepared 片段 PCM
 * @param request 渲染请求
 * @param deps 渲染依赖
 * @param signal 取消信号
 * @param onProgress 进度回调
 * @returns 候选结果
 */
export async function renderCandidate(
  prepared: PreparedClipPcm,
  request: RenderRequest,
  deps: PreviewRenderDeps,
  signal?: AbortSignal,
  onProgress?: (info: {
    readonly stageName: string;
    readonly completedStages: number;
    readonly totalStages: number;
  }) => void,
): Promise<RenderedCandidate> {
  const { clip } = prepared;
  const changes = diffEffective(request.base, request.effective);
  if (changes.length === 0) {
    return failed(request, clip.clipId, "", "NO_CHANGE", "参数与当前设置相同，没有可试听的改动", request.base);
  }
  const violations = protectedViolations(request.base, request.effective, request.protections);
  if (violations.length > 0) {
    return failed(
      request,
      clip.clipId,
      "",
      "PROTECTION_VIOLATION",
      `触碰了保护项：${violations.join("、")}`,
      request.base,
    );
  }
  let result: ProcessResult;
  try {
    result = await deps.process(prepared.contextSamples, clip.sampleRate, request.effective, {
      ...(signal ? { signal } : {}),
      metricsBefore: prepared.contextMetrics,
      ...(onProgress ? { onProgress } : {}),
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? "PROCESS_FAILED";
    if (code === "PROCESS_ABORTED") throw error;
    return failed(request, clip.clipId, "", code, "渲染失败，未生成可用版本", request.base);
  }
  if (signal?.aborted) throw Object.assign(new Error("渲染已取消"), { code: "PROCESS_ABORTED" });
  const samples = result?.samples;
  const expected = clip.end - clip.start;
  const contextLength = prepared.contextSamples[0]?.length ?? 0;
  if (
    !Array.isArray(samples) ||
    samples.length !== clip.channels ||
    !samples.every((channel) => channel instanceof Float32Array && channel.length === contextLength) ||
    result.sampleRate !== clip.sampleRate
  ) {
    return failed(request, clip.clipId, "", "LENGTH_MISMATCH", "输出声道、长度或采样率与输入不一致", request.base);
  }
  if (hasNonFinite(samples)) {
    return failed(request, clip.clipId, "", "NON_FINITE", "输出包含非有限采样", request.base);
  }
  const audible = trimContext(samples, prepared.contextStart, clip);
  if ((audible[0]?.length ?? 0) !== expected) {
    return failed(request, clip.clipId, "", "LENGTH_MISMATCH", "裁切后的可听窗长度不一致", request.base);
  }
  let metrics: MeasurementResult;
  try {
    metrics = await deps.measure(audible, clip.sampleRate);
  } catch {
    return failed(request, clip.clipId, "", "MEASURE_FAILED", "无法测量候选片段", request.base);
  }
  const before = metricSummary(prepared.dryMetrics);
  const after = metricSummary(metrics);
  if (signal?.aborted) throw Object.assign(new Error("渲染已取消"), { code: "PROCESS_ABORTED" });
  if (
    ![metrics.lufs, metrics.truePeakDbtp, metrics.peakDb, metrics.crestDb, metrics.clipping?.count].every(
      Number.isFinite,
    )
  ) {
    return failed(request, clip.clipId, "", "INVALID_METRICS", "候选测量值无效", request.base);
  }
  if (after.peakDb >= 0 || after.truePeakDbtp > 0 || audible.some((channel) => channel.some((v) => Math.abs(v) >= 1))) {
    return failed(request, clip.clipId, "", "OVER_PEAK", "候选超过满幅（峰值>0 dBFS）", request.base);
  }
  if (after.clippingCount > before.clippingCount + 0.5) {
    return failed(request, clip.clipId, "", "NEW_CLIPPING", "候选引入了新的削波", request.base);
  }
  const summary: CandidateSummary = {
    id: request.id,
    parentId: request.parentId,
    source: request.source,
    target: request.target,
    protections: request.protections,
    patch: request.patch,
    effectiveChanges: changes,
    paramsFingerprint: paramsFingerprint(request.effective),
    clipId: clip.clipId,
    rendererVersion: PREVIEW_RENDERER_VERSION,
    monitorGainDb: null,
    equalLoudness: false,
    status: "ready",
    remeasure: { dry: before, variant: after, delta: metricDelta(before, after) },
  };
  return {
    summary,
    pcm: audible,
    pcmFingerprintValue: fingerprintOf(audible),
  };
}

function fingerprintOf(samples: readonly Float32Array[]): string {
  // 延迟引用避免循环依赖：candidates.pcmFingerprint 是纯函数。
  let hash = 0x811c9dc5;
  const view = new DataView(new ArrayBuffer(4));
  for (const channel of samples) {
    for (let index = 0; index < channel.length; index += 1) {
      view.setFloat32(0, channel[index]!, true);
      for (let byte = 0; byte < 4; byte += 1) {
        hash ^= view.getUint8(byte);
        hash = Math.imul(hash, 0x01000193);
      }
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 候选组整理结果。 */
export interface AssignedGroup {
  readonly candidates: readonly RenderedCandidate[];
  /** 是否可以标记为等响组（可用于学习）。 */
  readonly equalLoudnessGroup: boolean;
  readonly reason: string | null;
  /** 原声监听增益 dB（与同组公式；未匹配时使用保护衰减）。 */
  readonly originalGainDb: number;
  /** 等效/重复被合并的版本 ID。 */
  readonly duplicates: readonly string[];
}

/**
 * 分配监听增益、标记等响组并剔除等效重复版本。
 *
 * @param dry 可听窗原声测量
 * @param rendered 已渲染候选
 * @param options 模式与比较资格
 * @returns 整理后的候选组
 */
export function assignMonitoring(
  dry: MetricSummary,
  rendered: readonly RenderedCandidate[],
  options: { readonly mode: "equal" | "actual"; readonly comparison: boolean },
): AssignedGroup {
  const ready = rendered.filter((entry) => entry.summary.status === "ready" && entry.pcm);
  const readings: Record<string, LoudnessReading> = {
    original: { lufs: dry.lufs, truePeakDbtp: dry.truePeakDbtp },
  };
  for (const entry of ready) {
    const variant = entry.summary.remeasure!.variant;
    readings[entry.summary.id] = { lufs: variant.lufs, truePeakDbtp: variant.truePeakDbtp };
  }
  const group = options.mode === "equal" && options.comparison && ready.length ? computeMonitorGains(readings) : null;
  const protection = protectionGainDb(readings);
  const duplicates: string[] = [];
  const seen: Array<{ fingerprint: string; effective: string; pcm: readonly Float32Array[] }> = [];
  const output: RenderedCandidate[] = [];
  for (const entry of rendered) {
    if (entry.summary.status !== "ready" || !entry.pcm) {
      output.push(entry);
      continue;
    }
    const effective = stableSerialize(entry.summary.effectiveChanges.map((change) => [change.key, change.after]));
    const duplicate = seen.find(
      (item) =>
        item.effective === effective ||
        item.fingerprint === entry.pcmFingerprintValue ||
        pcmEquals(item.pcm, entry.pcm!) ||
        maxPcmDiff(item.pcm, entry.pcm!) < 1e-6,
    );
    if (duplicate) {
      duplicates.push(entry.summary.id);
      output.push({
        ...entry,
        summary: {
          ...entry.summary,
          status: "failed",
          failureCode: "EQUIVALENT",
          failureMessage: "与另一版的有效参数或输出一致，未显示为两个版本",
        },
        pcm: null,
      });
      continue;
    }
    seen.push({ fingerprint: entry.pcmFingerprintValue ?? "", effective, pcm: entry.pcm });
    const gain = group && group.matched ? (group.gainsDb[entry.summary.id] ?? 0) : protection;
    output.push({
      ...entry,
      summary: {
        ...entry.summary,
        monitorGainDb: gain,
        equalLoudness: Boolean(group?.matched && gain !== null),
      },
    });
  }
  return {
    candidates: output,
    equalLoudnessGroup: Boolean(group?.matched),
    reason:
      options.mode === "actual"
        ? "LOUDNESS_MODE"
        : options.comparison
          ? (group?.reason ?? null)
          : "SHORT_OR_UNRELIABLE",
    originalGainDb: group?.matched ? (group.gainsDb["original"] ?? 0) : protection,
    duplicates,
  };
}

/** 逐轨复测临时监听副本，避免绝对门限改变导致理论等响失真。 */
export async function verifyMonitoring(
  prepared: PreparedClipPcm,
  group: AssignedGroup,
  measure: PreviewRenderDeps["measure"],
  check: () => void,
): Promise<AssignedGroup> {
  if (!group.equalLoudnessGroup) return group;
  const tracks = [{ pcm: prepared.drySamples, gain: group.originalGainDb }];
  for (const item of group.candidates) {
    if (item.pcm) tracks.push({ pcm: item.pcm, gain: item.summary.monitorGainDb! });
  }
  const readings: LoudnessReading[] = [];
  for (const { pcm, gain } of tracks) {
    check();
    const scale = dbToLinear(gain);
    try {
      const { lufs, truePeakDbtp } = await measure(
        pcm.map((channel) => channel.map((v) => v * scale)),
        prepared.clip.sampleRate,
      );
      readings.push({ lufs, truePeakDbtp });
    } catch {
      check();
      break;
    }
    check();
  }
  if (readings.length === tracks.length && verifyMatched(readings)) return group;
  const fallback = assignMonitoring(metricSummary(prepared.dryMetrics), group.candidates, {
    mode: "actual",
    comparison: false,
  });
  return { ...fallback, duplicates: group.duplicates, reason: "MATCH_VERIFICATION_FAILED" };
}

/** 监听增益转线性幅度（暴露给播放器）。 */
export { dbToLinear };

/** 重新导出渲染版本号供缓存键使用。 */
export const RENDERER_VERSION = PREVIEW_RENDERER_VERSION;

/** 处理链标识（仅用于缓存键）。 */
export type PreviewChain = ProcessChain;
