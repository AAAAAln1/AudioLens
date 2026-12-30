/**
 * StudioPreviewPort 实现：完全隔离于全局的片段试听服务。
 *
 * 只读访问原始音频源与冻结基线参数；自有取消域、Worker 缓存、测量与 PCM 缓存。
 * 绝不调用全局 applyParams / setParamState / recordHistory / identity 等写入接口。
 */
import {
  metricSummary,
  paramsFingerprint,
  pcmEquals,
  type CandidateSummary,
  type MetricSummary,
} from "../core/agent/vnext/candidates";
import { probeClip, readExact, selectClip, selectionHint, type ClipWindow } from "../core/agent/vnext/clip";
import { PreviewCache, pcmBytes, previewCacheKey } from "../core/agent/vnext/preview-cache";
import {
  PREVIEW_RENDERER_VERSION,
  assignMonitoring,
  prepareClipPcm,
  renderCandidate,
  verifyMonitoring,
  type PreparedClipPcm,
  type RenderedCandidate,
} from "../core/agent/vnext/preview-render";
import type { AudioSource } from "../core/audio/AudioSource";
import type { ParamState } from "../core/params/types";
import type { ProcessChain } from "../core/process/chain-profile";
import type { MeasureFn, ProcessFn } from "./audio-jobs";
import { ProcessWorkerCache, measureAudio, processAudio } from "./audio-jobs";
/** 结构化试听错误。 */
export class StudioPreviewError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "StudioPreviewError";
    this.code = code;
    this.details = details;
  }
}
/** 冻结基线快照。 */
export interface StudioBase {
  readonly params: ParamState;
  readonly sourceVersion: string;
  readonly chain: ProcessChain;
  readonly capturedAt: number;
}
/** 片段快照（轮内锁定）。 */
export interface ClipSnapshot {
  readonly clip: ClipWindow;
  readonly contextStart: number;
  readonly contextEnd: number;
  readonly comparison: boolean;
  readonly notes: readonly string[];
  readonly dryMetrics: MetricSummary;
  /** 可听窗原声完整测量（仅内存，供技能与诊断使用）。 */
  readonly measurement: import("../core/measure/types").MeasurementResult;
}
/** 候选句柄。 */
export interface CandidateHandle {
  readonly summary: CandidateSummary;
  readonly pcm: readonly Float32Array[] | null;
}
/** 服务依赖。 */
export interface StudioPreviewDeps {
  /** 原始音频源（只读，不释放）。 */
  readonly getSource: () => AudioSource | null;
  /** 源身份（sessionId/参数修订/结果 ID 等由宿主组合）。 */
  readonly getSourceVersion: () => string;
  /** 当前全局参数（只读，捕获时深拷贝）。 */
  readonly getParams: () => ParamState;
  /** 当前处理链。 */
  readonly getChain: () => ProcessChain;
  /** 工作台选区（仅线索）。 */
  readonly getSelection?: () => { readonly startSample: number; readonly endSample: number } | null;
  /** 用户主动定位过的播放头。 */
  readonly getPlayhead?: () => number | null;
  readonly process?: ProcessFn;
  readonly measure?: MeasureFn;
  readonly cacheLimitBytes?: number;
  readonly now?: () => number;
}
/** 片段准备输入。 */
export interface PrepareClipInput {
  readonly base?: StudioBase;
  readonly explicit?: { readonly start: number; readonly end: number } | null;
  readonly selection?: { readonly startSample: number; readonly endSample: number } | null;
  readonly playhead?: number | null;
  readonly probeCenter?: number | null;
  readonly targetSeconds?: number;
  readonly allowCenterFallback?: boolean;
  readonly signal?: AbortSignal;
}
/** 候选渲染输入。 */
export interface RenderVariantInput {
  readonly id: string;
  readonly parentId: string | null;
  readonly source: CandidateSummary["source"];
  readonly target: string;
  readonly protections: readonly string[];
  readonly patch: Readonly<Record<string, unknown>>;
  readonly effective: ParamState;
}
/** 渲染批次输入。 */
export interface RenderBatchInput {
  readonly base: StudioBase;
  readonly clipId: string;
  readonly variants: readonly RenderVariantInput[];
  readonly mode?: "equal" | "actual";
  readonly comparison?: boolean;
  readonly roundId?: string;
  readonly signal?: AbortSignal;
  readonly onCandidate?: (handle: CandidateHandle) => void;
  readonly onProgress?: (info: Readonly<Record<string, unknown>>) => void;
}
/** 渲染批次结果。 */
export interface RenderBatchResult {
  readonly roundId: string;
  readonly clipId: string;
  readonly candidates: readonly CandidateHandle[];
  readonly equalLoudnessGroup: boolean;
  readonly equalLoudnessReason: string | null;
  readonly originalGainDb: number;
  readonly duplicates: readonly string[];
  readonly dsp: number;
}
interface CachedRender {
  readonly summary: CandidateSummary;
  readonly pcm: readonly Float32Array[];
}
/**
 * 创建 Studio 隔离试听服务。
 *
 * @param deps 依赖
 * @returns 端口实现
 */
export function createStudioPreviewService(deps: StudioPreviewDeps) {
  const now = deps.now ?? (() => Date.now());
  const cache = new PreviewCache<CachedRender>(deps.cacheLimitBytes);
  const workers = new ProcessWorkerCache();
  const clips = new Map<string, { snapshot: ClipSnapshot; prepared: PreparedClipPcm }>();
  const candidates = new Map<string, { summary: CandidateSummary; key: string }>();
  let activeClip: { key: string; prepared: PreparedClipPcm } | null = null;
  let activeSourceVersion: string | null = null;
  let renderQueue: Promise<void> = Promise.resolve();
  let disposed = false;
  let activeController: AbortController | null = null;
  let roundSeq = 0;
  let dspTotal = 0;
  let comparisonMode: "equal" | "actual" = "equal";
  const processImpl: ProcessFn =
    deps.process ??
    ((samples, sampleRate, params, options) =>
      processAudio(samples, sampleRate, params, {
        chain: deps.getChain(),
        ...(options?.signal ? { signal: options.signal, session: workers, preview: false } : {}),
        ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options?.metricsBefore ? { metricsBefore: options.metricsBefore } : {}),
      }));
  const measureImpl: MeasureFn = deps.measure ?? measureAudio;
  const renderDeps = { process: processImpl, measure: measureImpl };
  const sourceVersionOf = (source: AudioSource): string => {
    const meta = source.meta;
    return [
      deps.getSourceVersion(),
      meta.sampleRate,
      meta.channels,
      meta.totalSamples,
      deps.getChain(),
      PREVIEW_RENDERER_VERSION,
    ].join("|");
  };
  const requireSource = (): AudioSource => {
    const source = deps.getSource();
    if (!source) throw new StudioPreviewError("CLIP_SOURCE_MISSING", "尚未导入可试听的音频。");
    return source;
  };
  const captureBase = (): StudioBase => {
    const source = requireSource();
    const params: ParamState = {};
    for (const [key, entry] of Object.entries(deps.getParams())) {
      params[key] = {
        value: Array.isArray(entry.value) ? [...(entry.value as unknown[])] : entry.value,
        source: entry.source,
        reason: entry.reason,
      };
    }
    return { params, sourceVersion: sourceVersionOf(source), chain: deps.getChain(), capturedAt: now() };
  };
  const assertSourceCurrent = (base: StudioBase): AudioSource => {
    const source = requireSource();
    if (sourceVersionOf(source) !== base.sourceVersion) {
      throw new StudioPreviewError("CLIP_SOURCE_CHANGED", "音频或参数版本已变化，请按当前设置重新试听。");
    }
    return source;
  };
  /**
   * 只读读取原始源样本（循环补齐短读；不释放宿主源）。
   *
   * @param startSample 起点
   * @param count 数量
   * @param signal 取消信号
   * @returns 每声道新数组
   */
  const readOriginal = async (startSample: number, count: number, signal?: AbortSignal): Promise<Float32Array[]> => {
    const source = requireSource();
    const total = source.meta.totalSamples;
    const start = Math.max(0, Math.min(total, Math.round(startSample)));
    const length = Math.max(0, Math.min(total - start, Math.round(count)));
    if (length === 0)
      return source.meta.channels === 2 ? [new Float32Array(0), new Float32Array(0)] : [new Float32Array(0)];
    const result = await readExact((startAt, wanted) => source.read(startAt, wanted), start, length, signal);
    if (result.eof || result.samples.length !== source.meta.channels) {
      if (signal?.aborted) throw new StudioPreviewError("PROCESS_ABORTED", "读取已取消");
      throw new StudioPreviewError("CLIP_READ_FAILED", "读取音频片段失败，请重试。");
    }
    return result.samples;
  };
  const prepareClip = async (input: PrepareClipInput = {}): Promise<ClipSnapshot> => {
    const source = requireSource();
    const base = input.base ?? captureBase();
    if (sourceVersionOf(source) !== base.sourceVersion) {
      throw new StudioPreviewError("CLIP_SOURCE_CHANGED", "音频已更换，请重新开始本轮试听。");
    }
    if (activeSourceVersion !== base.sourceVersion) {
      workers.dispose();
      activeClip = null;
      clips.clear();
      candidates.clear();
      cache.clear();
      activeSourceVersion = base.sourceVersion;
    }
    const meta = source.meta;
    const explicit = input.explicit ?? null;
    const rawSelection = input.selection !== undefined ? input.selection : (deps.getSelection?.() ?? null);
    const rawPlayhead = input.playhead !== undefined ? input.playhead : (deps.getPlayhead?.() ?? null);
    const { selection, playhead } = selectionHint(rawSelection, rawPlayhead, meta.totalSamples);
    const rawProbe = input.probeCenter ?? null;
    let probeCenter = typeof rawProbe === "number" && Number.isFinite(rawProbe) ? rawProbe : null;
    const needsProbe =
      !explicit && !selection && !(typeof playhead === "number") && probeCenter === null && !input.allowCenterFallback;
    if (needsProbe) {
      if (disposed) throw new StudioPreviewError("PROCESS_ABORTED", "试听已关闭");
      const probe = await probeClip(readOriginal, meta, input.signal);
      if (!probe.ok) throw new StudioPreviewError(probe.code, probe.message);
      probeCenter = probe.probe.center;
    }
    const selected = selectClip({
      totalSamples: meta.totalSamples,
      sampleRate: meta.sampleRate,
      channels: meta.channels,
      sourceId: sourceVersionOf(source),
      explicit,
      selection,
      playhead,
      probeCenter,
      ...(input.targetSeconds !== undefined ? { targetSeconds: input.targetSeconds } : {}),
      ...(input.allowCenterFallback ? { allowCenterFallback: true } : {}),
    });
    if (!selected.ok) throw new StudioPreviewError(selected.code, selected.message);
    const clip = selected.clip;
    const contextKey = `${base.sourceVersion}|${clip.clipId}`;
    let prepared: PreparedClipPcm;
    if (activeClip?.key === contextKey) {
      prepared = activeClip.prepared;
    } else {
      // 换片段或换输入时丢弃 Worker 重放状态。
      workers.dispose();
      try {
        prepared = await prepareClipPcm(source, clip, renderDeps, input.signal);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code ?? "CLIP_READ_FAILED";
        const message = error instanceof Error ? error.message : "读取片段失败";
        throw new StudioPreviewError(code, message);
      }
      if (input.signal?.aborted || disposed) {
        throw new StudioPreviewError("PROCESS_ABORTED", "读取已取消");
      }
      if (sourceVersionOf(source) !== base.sourceVersion) {
        throw new StudioPreviewError("CLIP_SOURCE_CHANGED", "音频或参数版本已变化，请按当前设置重新试听。");
      }
      activeClip = { key: contextKey, prepared };
    }
    if (activeClip?.key === contextKey) {
      clips.clear();
    }
    const snapshot: ClipSnapshot = {
      clip,
      contextStart: prepared.contextStart,
      contextEnd: prepared.contextEnd,
      comparison: selected.comparison,
      notes: selected.notes,
      dryMetrics: metricSummary(prepared.dryMetrics),
      measurement: prepared.dryMetrics,
    };
    clips.set(clip.clipId, { snapshot, prepared });
    return snapshot;
  };
  const runBatch = async (input: RenderBatchInput): Promise<RenderBatchResult> => {
    if (input.signal?.aborted || disposed) {
      throw new StudioPreviewError("PROCESS_ABORTED", "试听已取消");
    }
    const source = assertSourceCurrent(input.base);
    const entry = clips.get(input.clipId);
    if (!entry) throw new StudioPreviewError("CLIP_NOT_PREPARED", "请先选择并准备试听片段。");
    const { snapshot, prepared } = entry;
    const mode = input.mode ?? comparisonMode;
    const roundId = input.roundId ?? `round-${++roundSeq}`;
    // 历史卡片只保存缓存键，淘汰后不会从旁路继续持有 PCM。
    const keys = new Map<string, string>();
    const rendered: RenderedCandidate[] = [];
    let dsp = 0;
    const localController = new AbortController();
    const forward = (): void => localController.abort();
    input.signal?.addEventListener("abort", forward, { once: true });
    activeController = localController;
    try {
      for (const [index, variant] of input.variants.entries()) {
        if (input.signal?.aborted || localController.signal.aborted || disposed) {
          throw new StudioPreviewError("PROCESS_ABORTED", "试听已取消");
        }
        const fingerprint = paramsFingerprint(variant.effective);
        const key = previewCacheKey({
          sourceVersion: input.base.sourceVersion,
          clipId: snapshot.clip.clipId,
          contextStart: snapshot.contextStart,
          contextEnd: snapshot.contextEnd,
          sampleRate: snapshot.clip.sampleRate,
          channels: snapshot.clip.channels,
          chain: input.base.chain,
          rendererVersion: PREVIEW_RENDERER_VERSION,
          paramsFingerprint: fingerprint,
          measurementVersion: prepared.measurementVersion,
        });
        keys.set(variant.id, key);
        const cached = cache.touch(key, roundId, now());
        if (cached) {
          const hit: RenderedCandidate = {
            summary: {
              ...cached.summary,
              id: variant.id,
              parentId: variant.parentId,
              protections: variant.protections,
              source: variant.source,
              patch: variant.patch,
              target: variant.target,
            },
            pcm: cached.pcm,
            pcmFingerprintValue: null,
          };
          rendered.push(hit);
          input.onCandidate?.({ summary: hit.summary, pcm: cached.pcm });
          continue;
        }
        let result: RenderedCandidate;
        try {
          result = await renderCandidate(
            prepared,
            {
              id: variant.id,
              parentId: variant.parentId,
              source: variant.source,
              target: variant.target,
              protections: variant.protections,
              patch: variant.patch,
              base: input.base.params,
              effective: variant.effective,
            },
            renderDeps,
            localController.signal,
            (info) => input.onProgress?.({ ...info, candidateId: variant.id, variant: index + 1 }),
          );
        } catch (error) {
          const code = (error as { code?: string } | null)?.code ?? "TOOL_FAILED";
          if (code === "PROCESS_ABORTED" || input.signal?.aborted) {
            throw new StudioPreviewError("PROCESS_ABORTED", "试听已取消");
          }
          throw new StudioPreviewError(code, error instanceof Error ? error.message : "渲染失败");
        }
        dsp += 1;
        dspTotal += 1;
        if (result.summary.status === "ready" && result.pcm) {
          cache.set(key, { summary: result.summary, pcm: result.pcm }, pcmBytes(result.pcm), roundId, now());
        }
        rendered.push(result);
        input.onCandidate?.({ summary: result.summary, pcm: result.pcm });
      }
      const dry = snapshot.dryMetrics;
      const check = () => {
        if (localController.signal.aborted || disposed) throw new StudioPreviewError("PROCESS_ABORTED", "试听已取消");
        assertSourceCurrent(input.base);
      };
      const assigned = await verifyMonitoring(
        prepared,
        assignMonitoring(dry, rendered, {
          mode,
          comparison: input.comparison ?? snapshot.comparison,
        }),
        measureImpl,
        check,
      );
      check();
      for (const [id, entry] of candidates) if (!cache.has(entry.key)) candidates.delete(id);
      const handles: CandidateHandle[] = [];
      for (const item of assigned.candidates) {
        const byId = rendered.find((entry) => entry.summary.id === item.summary.id);
        const pcm = item.summary.status === "ready" ? (item.pcm ?? byId?.pcm ?? null) : null;
        const handle: CandidateHandle = { summary: item.summary, pcm };
        handles.push(handle);
        if (pcm) candidates.set(item.summary.id, { summary: item.summary, key: keys.get(item.summary.id)! });
      }
      void source;
      return {
        roundId,
        clipId: snapshot.clip.clipId,
        candidates: handles,
        equalLoudnessGroup: assigned.equalLoudnessGroup,
        equalLoudnessReason: assigned.reason,
        originalGainDb: assigned.originalGainDb,
        duplicates: assigned.duplicates,
        dsp,
      };
    } finally {
      input.signal?.removeEventListener("abort", forward);
      if (activeController === localController) activeController = null;
    }
  };
  const renderCandidates = async (input: RenderBatchInput): Promise<RenderBatchResult> => {
    if (disposed) throw new StudioPreviewError("PROCESS_ABORTED", "试听已关闭");
    // 每个会话最多一个候选渲染：调用依次排队，先就绪第一版再做第二版。
    const previous = renderQueue;
    let release: () => void = () => undefined;
    renderQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await runBatch(input);
    } finally {
      release();
    }
  };
  const invalidate = (): void => {
    activeController?.abort();
    activeController = null;
    workers.dispose();
    activeClip = null;
    activeSourceVersion = null;
    clips.clear();
    candidates.clear();
    cache.clear();
  };
  const dispose = (): void => {
    disposed = true;
    invalidate();
    candidates.clear();
    cache.clear();
  };
  const getCandidate = (id: string): CandidateHandle | null => {
    const entry = candidates.get(id);
    const pcm = entry && cache.get(entry.key)?.pcm;
    return entry && pcm ? { summary: entry.summary, pcm } : null;
  };
  const getClip = (clipId: string): ClipSnapshot | null => clips.get(clipId)?.snapshot ?? null;
  const getClipDryPcm = (clipId: string): readonly Float32Array[] | null =>
    clips.get(clipId)?.prepared.drySamples ?? null;
  const sourceVersion = (): string => {
    const source = deps.getSource();
    if (!source) return "missing";
    return sourceVersionOf(source);
  };
  return {
    captureBase,
    readOriginal,
    prepareClip,
    renderCandidates,
    getCandidate,
    getClip,
    getClipDryPcm,
    sourceVersion,
    invalidate,
    dispose,
    /** 切换比较模式（等响/实际音量）。 */
    setComparisonMode(mode: "equal" | "actual") {
      comparisonMode = mode;
    },
    /** 只读统计（测试/诊断）。 */
    stats: () => ({ ...cache.stats(), dspTotal, clips: clips.size, candidates: candidates.size }),
    /** 检测相同 PCM（供上层去重/测试）。 */
    samePcm: pcmEquals,
  };
}
export type StudioPreviewService = ReturnType<typeof createStudioPreviewService>;
