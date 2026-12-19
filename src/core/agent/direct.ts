/**
 * Agent 直接执行闭环：应用可逆参数、测量、评估目标、按规则迭代与停止。
 *
 * 所有写操作都经由宿主注入的 applyParams；本模块不接触音频，
 * 只处理参数快照、处理结果指标、事务与审计。
 */
import { probeWavHeader } from "../audio/wav";
import { AudioLensError, toAudioLensError } from "../errors";
import { AGENT_CONFIG_LIMITS, AGENT_DEFAULTS } from "../llm/limits";
import type { ProcessResult } from "../process/types";
import { validateProcessingResult } from "../process/validate";
import { PARAM_SCHEMA_MAP } from "../params/schema/index";
import { cloneValue } from "../params/defaults";
import type { ParamState } from "../params/types";
import { validateValue } from "../params/validate";
import { evaluationScore, evaluateGoal, metricSnapshot, proposeIterationPatch } from "./goals";
import type { AgentAuditEntry, AgentEvaluation, AgentGoalSpec, AgentTransaction, ParamChange } from "./types";

/** 直接执行宿主。 */
export interface DirectApplyHost {
  /** 当前参数。 */
  getParams(): ParamState;
  /** 当前处理结果指纹（无结果为 null）。 */
  getResultFingerprint(): string | null;
  /**
   * 写入参数并处理；失败必须抛出。
   *
   * @param params 目标参数
   * @returns 处理结果
   */
  applyParams(params: ParamState, signal?: AbortSignal): Promise<ProcessResult>;
  /**
   * 回滚参数（执行失败时调用）。
   *
   * @param params 执行前参数
   */
  restoreParams(params: ParamState): void | Promise<void>;
  /**
   * 生成事务 ID。
   *
   * @returns ID
   */
  nextTransactionId(): string;
  /**
   * 当前时间 ISO。
   *
   * @returns ISO 时间
   */
  now(): string;
}

/** 直接执行选项。 */
export interface DirectLoopOptions {
  /** 目标。 */
  readonly goal: AgentGoalSpec;
  /** 首轮参数补丁。 */
  readonly initialPatch: Readonly<Record<string, unknown>>;
  /** 宿主。 */
  readonly host: DirectApplyHost;
  /** 最大迭代次数，范围与网关配置一致。 */
  readonly maxIterations?: number;
  /** 实际阶段与轮次（从 1 起），iterating 表示本轮结束后继续。 */
  onStage?: (stage: "executing" | "measuring" | "evaluating" | "iterating", iteration: number) => void;
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /**
   * 事务回调。
   *
   * @param transaction 事务
   */
  onTransaction?: (transaction: AgentTransaction) => void;
  /**
   * 消息回调。
   *
   * @param text 文本
   */
  onMessage?: (text: string) => void;
}

/** 停止原因。 */
export type DirectStopReason = "met" | "not_met" | "max_iterations" | "no_improvement" | "oscillation" | "cancelled";

/** 直接执行结果。 */
export interface DirectLoopOutcome {
  /** 全部事务。 */
  readonly transactions: readonly AgentTransaction[];
  /** 最后评估。 */
  readonly evaluation: AgentEvaluation | null;
  /** 停止原因。 */
  readonly stopped: DirectStopReason;
  /** 区分连续无改善与补丁耗尽。 */
  readonly stagnant?: boolean;
  /** 错误码（oscillation 等）。 */
  readonly errorCode: string | null;
  /** 面向用户的说明。 */
  readonly messages: readonly string[];
}

/**
 * 读取参数值用于比较。
 *
 * @param value 值
 * @returns 稳定文本
 */
function stableValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableValue(entry)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${key}:${stableValue(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * 被拒绝的参数条目。
 */
export interface RejectedParam {
  /** 参数键。 */
  readonly key: string;
  /** 拒绝原因。 */
  readonly message: string;
}

/** 参数合并结果。 */
export interface ParamMergeResult {
  /** 合并后的参数。 */
  readonly state: ParamState;
  /** 被拒绝的键；非空表示补丁不合法。 */
  readonly rejected: readonly RejectedParam[];
}

/**
 * 合并参数补丁；未知键与非法值进入拒绝清单，不静默丢弃。
 *
 * @param base 当前参数
 * @param patch 补丁
 * @returns 合并结果与拒绝清单
 */
export function mergeParamStateChecked(base: ParamState, patch: Readonly<Record<string, unknown>>): ParamMergeResult {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(base)) {
    next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  const rejected: RejectedParam[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!Object.prototype.hasOwnProperty.call(PARAM_SCHEMA_MAP, key) || !definition) {
      rejected.push({ key, message: "未知参数键" });
      continue;
    }
    const validation = validateValue(definition, value);
    if (!validation.ok) {
      rejected.push({ key, message: validation.message });
      continue;
    }
    next[key] = { value: cloneValue(value), source: "model", reason: "Agent 迭代调整" };
  }
  return { state: next, rejected };
}

/**
 * 合并参数补丁；存在未知键或非法值时抛出 PARAM_INVALID。
 *
 * @param base 当前参数
 * @param patch 补丁
 * @returns 新参数
 * @throws AudioLensError 补丁包含未知键或非法值
 */
export function mergeParamState(base: ParamState, patch: Readonly<Record<string, unknown>>): ParamState {
  const merged = mergeParamStateChecked(base, patch);
  if (merged.rejected.length > 0) {
    const detail = merged.rejected.map((entry) => `${entry.key}（${entry.message}）`).join("；");
    throw new AudioLensError("PARAM_INVALID", `参数补丁被拒绝：${detail}`);
  }
  return merged.state;
}

/**
 * 计算变更集。
 *
 * @param before 执行前
 * @param after 执行后
 * @returns 变更
 */
export function computeChangeSet(before: ParamState, after: ParamState): ParamChange[] {
  const changes: ParamChange[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of Array.from(keys).sort()) {
    const from = before[key]?.value;
    const to = after[key]?.value;
    if (stableValue(from) !== stableValue(to)) {
      changes.push({ key, from: from ?? null, to: to ?? null });
    }
  }
  return changes;
}

/**
 * 构造审计记录。
 *
 * @param id ID
 * @param timestamp 时间
 * @param action 动作
 * @param detail 说明
 * @param transactionId 事务
 * @returns 记录
 */
function auditEntry(
  id: string,
  timestamp: string,
  action: AgentAuditEntry["action"],
  detail: string,
  transactionId: string,
): AgentAuditEntry {
  return { id, timestamp, actor: "agent", action, detail, transactionId };
}

/**
 * 构造事务 ID（宿主可覆写）。
 *
 * @param base 基础 ID
 * @param iteration 迭代轮次（0 起）
 * @returns 事务 ID
 */
export function directTransactionId(base: string, iteration: number): string {
  return `${base}-${iteration + 1}`;
}

/**
 * 检测参数震荡：当前补丁与两轮前相同且评分未提升。
 *
 * @param history 历史
 * @param patch 当前补丁
 * @param score 当前评分
 * @returns 是否震荡
 */
export function detectOscillation(
  history: readonly { patch: Readonly<Record<string, unknown>>; score: number }[],
  patch: Readonly<Record<string, unknown>>,
  score: number,
): boolean {
  const twoBack = history[history.length - 2];
  return Boolean(twoBack && stableValue(twoBack.patch) === stableValue(patch) && score <= twoBack.score + 0.001);
}

// 仅标记本次桥接返回的副本，不在事务或缓存中保留大文件。
const verifiedStreams = new WeakSet<ProcessResult>();

/** 只读取 WavStreamWriter 写出的固定头，核对声明长度与实际负载。 */
export async function verifyStreamOutput(result: ProcessResult, blob: Blob, bitDepth: number): Promise<ProcessResult> {
  const invalid = new AudioLensError("PROCESS_OUTPUT_INVALID", "流式 WAV 产物无效");
  if (!(blob instanceof Blob) || blob.size <= 44 || result.samples?.length !== 0) throw invalid;
  const bytes = await blob
    .slice(0, 44)
    .arrayBuffer()
    .catch(() => null);
  if (!bytes) throw invalid;
  const { header } = probeWavHeader(new Uint8Array(bytes));
  if (
    !header ||
    header.sampleRate !== result.sampleRate ||
    header.channels !== result.metricsAfter?.channels ||
    header.bitsPerSample !== bitDepth ||
    header.dataLength !== (result.metricsAfter.samplesPerChannel * header.channels * bitDepth) / 8 ||
    header.dataOffset + header.dataLength !== blob.size ||
    new DataView(bytes).getUint32(4, true) !== blob.size - 8
  )
    throw invalid;
  const verified = { ...result };
  verifiedStreams.add(verified);
  return verified;
}

/** 宿主返回后检查输出声道、指纹和目标评估依赖的测量值。 */
function validateDirectResult(result: ProcessResult): void {
  if (
    !Array.isArray(result?.samples) ||
    (!result.samples[0]?.length && !verifiedStreams.has(result)) ||
    !Array.from(result.samples).every((channel) => channel instanceof Float32Array) ||
    !Number.isSafeInteger(result.sampleRate) ||
    result.sampleRate <= 0 ||
    typeof result.deterministicFingerprint !== "string" ||
    !result.deterministicFingerprint.trim()
  ) {
    throw new AudioLensError("PROCESS_OUTPUT_INVALID", "DSP 输出声道、采样率或指纹无效");
  }
  if (result.samples.length) validateProcessingResult(result.samples, result.samples[0]!.length);
  for (const measurement of [result.metricsBefore, result.metricsAfter]) {
    if (
      !measurement ||
      measurement.sampleRate !== result.sampleRate ||
      measurement.channels !== result.metricsBefore.channels ||
      measurement.samplesPerChannel !== result.metricsBefore.samplesPerChannel ||
      !Number.isSafeInteger(measurement.samplesPerChannel) ||
      measurement.samplesPerChannel <= 0 ||
      ![1, 2].includes(measurement.channels) ||
      !Array.isArray(measurement.bands) ||
      !measurement.bands.length ||
      !measurement.bands.every((band) => Number.isFinite(band?.energyDb)) ||
      ![measurement.peakDb, measurement.rmsDb, ...Object.values(metricSnapshot(measurement))].every(Number.isFinite)
    ) {
      throw new AudioLensError("PROCESS_OUTPUT_INVALID", "DSP 测量数据无效");
    }
  }
}

/**
 * 运行直接执行闭环。
 *
 * @param options 选项
 * @returns 结果
 */
export async function runDirectLoop(options: DirectLoopOptions): Promise<DirectLoopOutcome> {
  const { min, max } = AGENT_CONFIG_LIMITS.maxIterations;
  const requested = options.maxIterations ?? AGENT_DEFAULTS.maxIterations;
  const maxIterations = Math.max(
    min,
    Math.min(max, Number.isFinite(requested) ? Math.trunc(requested) : AGENT_DEFAULTS.maxIterations),
  );
  const transactions: AgentTransaction[] = [];
  const messages: string[] = [];
  const history: Array<{ patch: Readonly<Record<string, unknown>>; score: number }> = [];
  let patch: Record<string, unknown> = { ...options.initialPatch };
  let evaluation: AgentEvaluation | null = null;
  let stagnant = 0;
  let previousScore = Number.NEGATIVE_INFINITY;

  const pushMessage = (text: string): void => {
    messages.push(text);
    options.onMessage?.(text);
  };

  const cancelled = (): DirectLoopOutcome => ({
    transactions,
    evaluation,
    stopped: "cancelled",
    errorCode: null,
    messages,
  });
  const checkCancelled = (): void => {
    if (options.signal?.aborted) throw new AudioLensError("PROCESS_ABORTED", "执行已取消");
  };

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if (options.signal?.aborted) {
      return cancelled();
    }
    if (Object.keys(patch).length === 0) {
      return { transactions, evaluation, stopped: "no_improvement", errorCode: null, messages };
    }
    const beforeParams = mergeParamState(options.host.getParams(), {});
    const merged = mergeParamStateChecked(beforeParams, patch);
    if (merged.rejected.length > 0) {
      const detail = merged.rejected.map((entry) => `${entry.key}（${entry.message}）`).join("；");
      pushMessage(`参数校验失败，未应用任何修改：${detail}`);
      throw new AudioLensError("PARAM_INVALID", `参数补丁被拒绝：${detail}`);
    }
    const nextParams = merged.state;
    const changeSet = computeChangeSet(beforeParams, nextParams);
    if (changeSet.length === 0) {
      return { transactions, evaluation, stopped: "no_improvement", errorCode: null, messages };
    }
    if (iteration > 0) {
      options.onStage?.("iterating", iteration);
      if (options.signal?.aborted) return cancelled();
    }
    const startedAt = options.host.now();
    const beforeFingerprint = options.host.getResultFingerprint();
    options.onStage?.("executing", iteration + 1);
    if (options.signal?.aborted) return cancelled();
    let transaction: AgentTransaction;
    let goalEvaluation: AgentEvaluation;
    let score: number;
    let failureCode: AudioLensError["code"] = "AGENT_TOOL_FAILED";
    try {
      const result = await options.host.applyParams(nextParams, options.signal);
      checkCancelled();
      failureCode = "PROCESS_OUTPUT_INVALID";
      options.onStage?.("measuring", iteration + 1);
      checkCancelled();
      validateDirectResult(result);
      checkCancelled();
      failureCode = "AGENT_EVALUATION_FAILED";
      options.onStage?.("evaluating", iteration + 1);
      checkCancelled();
      const transactionId = options.host.nextTransactionId();
      const appliedAt = options.host.now();
      goalEvaluation = evaluateGoal(
        options.goal,
        result.metricsBefore,
        result.metricsAfter,
        transactionId,
        iteration,
        appliedAt,
      );
      score = evaluationScore(goalEvaluation);
      if (
        !Number.isFinite(score) ||
        !Number.isFinite(goalEvaluation.confidence) ||
        goalEvaluation.metrics.some((metric) =>
          [metric.before, metric.after, metric.delta, metric.target, metric.tolerance].some(
            (value) => value !== null && !Number.isFinite(value),
          ),
        )
      ) {
        throw new AudioLensError("AGENT_EVALUATION_FAILED", "评估结果包含无效数值");
      }
      const auditEntries = [
        auditEntry(`${transactionId}-apply`, appliedAt, "apply", `应用 ${changeSet.length} 个参数`, transactionId),
        auditEntry(
          `${transactionId}-evaluate`,
          appliedAt,
          "evaluate",
          `目标评估：${goalEvaluation.success}`,
          transactionId,
        ),
      ];
      transaction = {
        transactionId,
        source: "agent",
        beforeParams,
        afterParams: nextParams,
        beforeResultFingerprint: beforeFingerprint,
        afterResultFingerprint: result.deterministicFingerprint,
        changeSet,
        startedAt,
        appliedAt,
        undoAvailable: true,
        evaluation: goalEvaluation,
        auditEntries,
        iteration,
      };
      checkCancelled();
    } catch (error) {
      const wrapped = toAudioLensError(error, failureCode);
      const aborted =
        options.signal?.aborted ||
        wrapped.code === "PROCESS_ABORTED" ||
        (error instanceof Error && error.name === "AbortError") ||
        (error instanceof DOMException && error.name === "AbortError");
      try {
        await options.host.restoreParams(beforeParams);
      } catch (rollbackError) {
        const reason = toAudioLensError(rollbackError, "AGENT_ROLLBACK_FAILED");
        const message = `本轮${aborted ? "取消" : "执行失败"}，回滚失败：${reason.message}（原因为${wrapped.message}）`;
        pushMessage(message);
        throw new AudioLensError("AGENT_ROLLBACK_FAILED", message, {
          iteration: iteration + 1,
          originalCode: wrapped.code,
        });
      }
      if (aborted || options.signal?.aborted) return cancelled();
      pushMessage(
        `本轮执行失败，已回滚到本轮开始前的参数；前序事务的可撤销记录仍保留（共 ${transactions.length} 条）：${wrapped.message}`,
      );
      throw wrapped;
    }
    evaluation = goalEvaluation;
    transactions.push(transaction);
    options.onTransaction?.(transaction);
    if (options.signal?.aborted) return cancelled();
    pushMessage(
      `第 ${iteration + 1} 轮：${goalEvaluation.success === "met" ? "已达标" : goalEvaluation.success === "partial" ? "部分达标" : "未达标"}（置信度 ${(goalEvaluation.confidence * 100).toFixed(0)}%）`,
    );
    if (options.signal?.aborted) return cancelled();
    if (goalEvaluation.success === "met") {
      return { transactions, evaluation, stopped: "met", errorCode: null, messages };
    }
    if (score <= previousScore + 0.001) {
      stagnant += 1;
    } else {
      stagnant = 0;
    }
    if (detectOscillation(history, patch, score)) {
      return { transactions, evaluation, stopped: "oscillation", errorCode: "AGENT_OSCILLATION", messages };
    }
    if (stagnant >= 2) {
      return { transactions, evaluation, stopped: "no_improvement", stagnant: true, errorCode: null, messages };
    }
    history.push({ patch: { ...patch }, score });
    previousScore = score;
    if (iteration + 1 >= maxIterations) {
      break;
    }
    patch = proposeIterationPatch(goalEvaluation, options.host.getParams());
  }
  const stopped: DirectStopReason = evaluation?.success === "partial" ? "not_met" : "max_iterations";
  return { transactions, evaluation, stopped, errorCode: null, messages };
}
