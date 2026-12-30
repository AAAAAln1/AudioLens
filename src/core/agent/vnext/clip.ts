/**
 * Studio 单片段选窗：原始采样率整数样本坐标 `[start, end)`。
 *
 * 规则见验收规范 4.2：显式位置优先且无效不回退；缺省 12 秒、4–20 秒可调；
 * 波形框选保留完整区间；文字指定的超长范围取中部 12 秒；短文件用可用长度；
 * 不足 400 ms 或不可靠响度时只可听原声，不参与等响偏好比较。
 */

import { PREVIEW_CACHE_BYTES } from "./preview-cache";

/** 片段快照（轮内锁定）。 */
export interface ClipWindow {
  readonly clipId: string;
  readonly sourceId: string;
  readonly start: number;
  readonly end: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly reason: string;
}

/** 读取函数（每声道新数组，可短读）。 */
export type ReadSamples = (start: number, count: number, signal?: AbortSignal) => Promise<Float32Array[]>;

/** 选窗输入。 */
export interface ClipInput {
  readonly totalSamples: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sourceId: string;
  /** 显式消息时间或卡内拖选（样本）。 */
  readonly explicit?: { readonly start: number; readonly end: number } | null;
  /** 已存在且有效的工作台选区。 */
  readonly selection?: { readonly startSample: number; readonly endSample: number } | null;
  /** 用户主动定位过的播放头。 */
  readonly playhead?: number | null;
  /** 探测/峰值摘要给出的有声中心。 */
  readonly probeCenter?: number | null;
  /** 卡内调整的目标时长（秒，4–20）。 */
  readonly targetSeconds?: number;
  /** 是否允许无任何位置线索时使用文件中部（仅离线/测试兜底）。 */
  readonly allowCenterFallback?: boolean;
}

/** 选窗结果。 */
export type ClipResult =
  | {
      readonly ok: true;
      readonly clip: ClipWindow;
      /** 是否允许等响偏好比较。 */
      readonly comparison: boolean;
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export const CLIP_LIMITS = Object.freeze({
  defaultSeconds: 12,
  minSeconds: 4,
  maxSeconds: 20,
  contextSeconds: 2,
  minimumComparisonMs: 400,
  shortNoticeMs: 4000,
});

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function validRange(total: number, start: unknown, end: unknown): { start: number; end: number } | null {
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end > total ||
    end <= start
  ) {
    return null;
  }
  return { start, end };
}

function clipIdOf(sourceId: string, start: number, end: number): string {
  return `${sourceId}@${start}-${end}`;
}

/** 规范化的基础校验。 */
function validateMeta(input: ClipInput): string | null {
  if (!Number.isSafeInteger(input.totalSamples) || input.totalSamples <= 0) return "音频长度无效";
  if (!Number.isFinite(input.sampleRate) || input.sampleRate < 8000) return "采样率无效";
  if (![1, 2].includes(input.channels)) return "声道数无效";
  return null;
}

function targetLength(input: ClipInput): number {
  const seconds = input.targetSeconds ?? CLIP_LIMITS.defaultSeconds;
  const clamped = Number.isFinite(seconds)
    ? clamp(seconds, CLIP_LIMITS.minSeconds, CLIP_LIMITS.maxSeconds)
    : CLIP_LIMITS.defaultSeconds;
  return Math.round(clamped * input.sampleRate);
}

function build(
  input: ClipInput,
  start: number,
  end: number,
  reason: string,
  extraNotes: readonly string[] = [],
): ClipResult {
  const length = end - start;
  const ms = (length / input.sampleRate) * 1000;
  const notes = [...extraNotes];
  if (
    start === 0 &&
    end === input.totalSamples &&
    input.totalSamples < Math.round(CLIP_LIMITS.defaultSeconds * input.sampleRate)
  ) {
    notes.push("文件较短，使用全部可用长度");
  }
  if (ms < CLIP_LIMITS.minimumComparisonMs) {
    notes.push("片段不足 400 ms：可听原声，但不作等响偏好比较；请扩大选段或换到有声处。");
    return {
      ok: true,
      clip: {
        clipId: clipIdOf(input.sourceId, start, end),
        sourceId: input.sourceId,
        start,
        end,
        sampleRate: input.sampleRate,
        channels: input.channels,
        reason,
      },
      comparison: false,
      notes,
    };
  }
  if (ms < CLIP_LIMITS.shortNoticeMs) {
    notes.push("短片段，结果仅供参考");
  }
  return {
    ok: true,
    clip: {
      clipId: clipIdOf(input.sourceId, start, end),
      sourceId: input.sourceId,
      start,
      end,
      sampleRate: input.sampleRate,
      channels: input.channels,
      reason,
    },
    comparison: true,
    notes,
  };
}

/**
 * 从显式/选区区间取窗：超 20 秒取中部 12 秒，其余保持原长度。
 *
 * @param input 输入
 * @param range 校验通过的区间
 * @param reason 原因
 * @returns 结果
 */
function fromRange(input: ClipInput, range: { start: number; end: number }, reason: string): ClipResult {
  const length = range.end - range.start;
  const maxLength = Math.round(CLIP_LIMITS.maxSeconds * input.sampleRate);
  if (length <= maxLength) return build(input, range.start, range.end, reason);
  const wanted = Math.round(CLIP_LIMITS.defaultSeconds * input.sampleRate);
  const center = (range.start + range.end) / 2;
  const start = clamp(Math.round(center - wanted / 2), range.start, range.end - wanted);
  return build(input, start, start + wanted, reason, [
    `选区超过 20 秒，取区间中部 12 秒（${(start / input.sampleRate).toFixed(2)}–${((start + wanted) / input.sampleRate).toFixed(2)} 秒）`,
  ]);
}

/** 把工作台选区归一化为有效范围或单击位置；越界选区忽略，交给探测。 */
export function selectionHint(
  raw: { readonly startSample: number; readonly endSample: number } | null,
  playhead: number | null,
  total: number,
): {
  readonly selection: { startSample: number; endSample: number } | null;
  readonly playhead: number | null;
} {
  const safe =
    raw &&
    Number.isSafeInteger(raw.startSample) &&
    Number.isSafeInteger(raw.endSample) &&
    raw.startSample >= 0 &&
    raw.endSample > raw.startSample &&
    raw.endSample <= total;
  const point =
    raw &&
    Number.isSafeInteger(raw.startSample) &&
    raw.startSample === raw.endSample &&
    raw.startSample >= 0 &&
    raw.startSample <= total
      ? raw.startSample
      : null;
  return {
    selection: safe ? { startSample: raw!.startSample, endSample: raw!.endSample } : null,
    playhead: typeof playhead === "number" && Number.isFinite(playhead) ? playhead : point,
  };
}

/**
 * 选择试听片段。
 *
 * @param input 位置线索
 * @returns 片段或明确失败
 */
export function selectClip(input: ClipInput): ClipResult {
  const invalid = validateMeta(input);
  if (invalid) return { ok: false, code: "CLIP_INVALID_SOURCE", message: invalid };
  const total = input.totalSamples;
  // 1. 显式位置：无效时必须重新选择，不能偷换为片头。
  if (input.explicit !== undefined && input.explicit !== null) {
    const range = validRange(total, input.explicit.start, input.explicit.end);
    if (!range) return { ok: false, code: "CLIP_INVALID_SELECTION", message: "指定位置无效，请重新选择试听片段。" };
    return fromRange(input, range, "explicit");
  }
  // 2. 工作台已有有效选区。
  if (input.selection) {
    const range = validRange(total, input.selection.startSample, input.selection.endSample);
    if (range) {
      // 两版候选须能同时驻留，否则第一版刚生成就会被第二版淘汰。
      const maxFrames = Math.floor(PREVIEW_CACHE_BYTES / (2 * input.channels * Float32Array.BYTES_PER_ELEMENT));
      if (range.end - range.start > maxFrames) {
        return {
          ok: false,
          code: "CLIP_SELECTION_TOO_LONG",
          message: `选区超出两版试听缓存，请缩短到 ${Math.floor(maxFrames / input.sampleRate)} 秒以内。`,
        };
      }
      return build(input, range.start, range.end, "workbench_selection");
    }
  }
  const wanted = Math.min(targetLength(input), total);
  const fitWindow = (center: number): { start: number; end: number } => {
    if (wanted >= total) return { start: 0, end: total };
    const start = clamp(Math.round(center - wanted / 2), 0, total - wanted);
    return { start, end: start + wanted };
  };
  // 3. 用户主动定位过的播放头。
  if (
    typeof input.playhead === "number" &&
    Number.isFinite(input.playhead) &&
    input.playhead >= 0 &&
    input.playhead <= total
  ) {
    const range = fitWindow(clamp(Math.round(input.playhead), 0, total));
    return build(input, range.start, range.end, "playhead");
  }
  // 4. 峰值/探测给出的有声中心。
  if (typeof input.probeCenter === "number" && Number.isFinite(input.probeCenter)) {
    const range = fitWindow(clamp(input.probeCenter, 0, total));
    return build(input, range.start, range.end, "probe");
  }
  if (input.allowCenterFallback) {
    const range = fitWindow(total / 2);
    return build(input, range.start, range.end, "center_fallback");
  }
  return { ok: false, code: "CLIP_NEEDS_LOCATION", message: "还没有可用的选段线索，请指定时间或先完成音频诊断。" };
}

/**
 * 片段前后的真实源上下文区间（最多 2 秒，截到文件边界）。
 *
 * @param clip 片段
 * @param totalSamples 源总样本数
 * @param contextSeconds 上下文秒数
 * @returns 上下文区间
 */
export function contextRange(
  clip: Pick<ClipWindow, "start" | "end" | "sampleRate">,
  totalSamples: number,
  contextSeconds = CLIP_LIMITS.contextSeconds,
): { start: number; end: number } {
  const pad = Math.round(Math.max(0, contextSeconds) * clip.sampleRate);
  return { start: Math.max(0, clip.start - pad), end: Math.min(totalSamples, clip.end + pad) };
}

/**
 * 裁出可听窗样本（与源同坐标，原缓冲不变）。
 *
 * @param samples 带上下文样本
 * @param contextStart 上下文起点
 * @param clip 片段
 * @returns 可听窗每声道新数组
 */
export function trimContext(
  samples: readonly Float32Array[],
  contextStart: number,
  clip: Pick<ClipWindow, "start" | "end">,
): Float32Array[] {
  const offset = clip.start - contextStart;
  const length = clip.end - clip.start;
  return samples.map((channel) => channel.slice(offset, offset + length));
}

/** 短读补齐：按声道读取到请求长度或明确 EOF。 */
export async function readExact(
  read: ReadSamples,
  start: number,
  count: number,
  signal?: AbortSignal,
): Promise<{ samples: Float32Array[]; eof: boolean }> {
  const output: Float32Array[] = [];
  const check = () => {
    if (signal?.aborted) throw Object.assign(new Error("ABORTED"), { code: "PROCESS_ABORTED" });
  };
  let received = 0;
  while (received < count) {
    check();
    const part = await read(start + received, count - received, signal);
    check();
    const length = part[0]?.length ?? 0;
    if (
      !length ||
      length > count - received ||
      (received && part.length !== output.length) ||
      part.some((channel) => !(channel instanceof Float32Array) || channel.length !== length)
    ) {
      return { samples: [], eof: true };
    }
    if (!received) for (let i = 0; i < part.length; i++) output.push(new Float32Array(count));
    part.forEach((channel, i) => output[i]!.set(channel, received));
    received += length;
  }
  return { samples: output, eof: false };
}

/** 探测结果。 */
export interface ClipProbe {
  readonly center: number;
  readonly rmsDb: number;
  readonly peak: number;
  readonly score: number;
}

/**
 * 最多探测 5 个均匀分布的候选中心，各读不超过 1 秒；排除近静音与非有限值，
 * 优先有声且不过载的中等能量处，并列取靠前者。
 *
 * @param read 读取函数
 * @param meta 音频信息
 * @param signal 取消信号
 * @returns 最佳探测中心或失败
 */
export async function probeClip(
  read: ReadSamples,
  meta: { readonly totalSamples: number; readonly sampleRate: number; readonly channels: number },
  signal?: AbortSignal,
): Promise<
  { ok: true; probe: ClipProbe; probes: readonly ClipProbe[] } | { ok: false; code: string; message: string }
> {
  const total = meta.totalSamples;
  if (!Number.isSafeInteger(total) || total <= 0) {
    return { ok: false, code: "CLIP_INVALID_SOURCE", message: "音频长度无效" };
  }
  const count = Math.min(meta.sampleRate, total);
  const margin = Math.min(count, Math.floor(total * 0.1));
  const span = total - margin * 2;
  const centers: number[] = [];
  const points = total >= count * 5 ? 5 : 1;
  for (let index = 0; index < points; index += 1) {
    const ratio = points === 1 ? 0.5 : index / (points - 1);
    centers.push(Math.round(margin + span * ratio));
  }
  const probes: ClipProbe[] = [];
  let readError = false;
  for (const center of centers) {
    if (signal?.aborted) throw new Error("ABORTED");
    const start = clamp(center - Math.floor(count / 2), 0, Math.max(0, total - count));
    let samples: Float32Array[];
    try {
      const result = await readExact(read, start, count, signal);
      if (result.eof) {
        readError = true;
        continue;
      }
      samples = result.samples;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.message === "ABORTED")) throw error;
      readError = true;
      continue;
    }
    if (samples.length !== meta.channels) continue;
    let peak = 0;
    let sumSquares = 0;
    let frames = 0;
    let finite = true;
    for (const channel of samples) {
      if (channel.length === 0) finite = false;
      for (let index = 0; index < channel.length; index += 1) {
        const value = channel[index]!;
        if (!Number.isFinite(value)) {
          finite = false;
          break;
        }
        const absolute = Math.abs(value);
        if (absolute > peak) peak = absolute;
        sumSquares += value * value;
        frames += 1;
      }
      if (!finite) break;
    }
    if (!finite || frames === 0) continue;
    const rms = Math.sqrt(sumSquares / frames);
    const rmsDb = 20 * Math.log10(Math.max(1e-12, rms));
    // 近静音或明显过载的窗口不作候选。
    if (rmsDb < -60 || peak < 0.001) continue;
    const overloadPenalty = peak > 0.98 ? 30 : 0;
    const score = -Math.abs(rmsDb + 22) - overloadPenalty;
    probes.push({ center: clamp(center, 0, total), rmsDb, peak, score });
  }
  if (!probes.length) {
    return {
      ok: false,
      code: "CLIP_NO_SIGNAL",
      message: readError ? "读取片段失败，请重试或手动选择位置。" : "未探测到有效声音，请手动指定试听位置。",
    };
  }
  const best = probes.reduce((current, candidate) => (candidate.score > current.score ? candidate : current));
  return { ok: true, probe: best, probes };
}
