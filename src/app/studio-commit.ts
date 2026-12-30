/**
 * StudioCommitPort：全曲应用的唯一写入路径（只给显式确认按钮使用）。
 *
 * - 先核对当前 ready/done、非编辑草稿、身份与参数快照完全相符。
 * - 暂存完整渲染与复测，通过后无 await 原子发布参数、结果、URL、报告与 identity。
 * - 全局历史与助手卡共享同一逻辑事务 ID；两处撤销只消费同一次最新修改。
 */
import { computeChangeSet, verifyStreamOutput } from "../core/agent/direct";
import { paramsFingerprint } from "../core/agent/vnext/candidates";
import { AudioLensError } from "../core/errors";
import { cloneValue } from "../core/params/defaults";
import type { ParamState } from "../core/params/types";
import type { ProcessResult } from "../core/process/types";
import type { VerifyReport } from "../core/verify/types";
import type { UseParamHistoryReturn } from "./useParamHistory";
import type { UsePipelineReturn } from "./usePipeline";

/** 提交前期望的身份快照（一次性动作令牌绑定）。 */
export interface CommitExpectation {
  readonly sessionId: number;
  readonly paramsRevision: number;
  readonly resultId: number;
  readonly sourceVersion: string;
}

/** 全曲提交输入。 */
export interface CommitChosenInput {
  readonly candidateId: string;
  readonly params: ParamState;
  readonly paramsFingerprint: string;
  readonly expected: CommitExpectation;
  readonly summary?: string;
  readonly signal?: AbortSignal;
}

/** 提交回执。 */
export interface CommitReceipt {
  readonly transactionId: string;
  readonly candidateId: string;
  readonly paramsFingerprint: string;
  readonly beforeParams: ParamState;
  readonly afterParams: ParamState;
  readonly changeSet: readonly import("../core/agent/types").ParamChange[];
  readonly beforeResultFingerprint: string | null;
  readonly afterResultFingerprint: string;
  readonly verifyReport: VerifyReport;
  readonly measurements?: Pick<ProcessResult, "metricsBefore" | "metricsAfter">;
  readonly publishedAt: string;
  readonly sessionId: number;
  readonly paramsRevision: number;
  readonly resultId: number;
}

/** 提交结果。 */
export type CommitOutcome =
  | { readonly ok: true; readonly receipt: CommitReceipt }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly conflict?: boolean };

/** 撤销结果。 */
export type UndoCommittedOutcome =
  | { readonly ok: true; readonly restored: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Studio 提交端口。 */
export interface StudioCommitPort {
  commitChosen(input: CommitChosenInput): Promise<CommitOutcome>;
  undoCommitted(transactionId: string): UndoCommittedOutcome;
  canUndoCommitted(transactionId: string): boolean;
  getReceipt(transactionId: string): CommitReceipt | null;
}

function copyParams(params: ParamState): ParamState {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(params)) {
    next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  return next;
}

/**
 * 创建 Studio 提交端口。
 *
 * @param deps 流水线、全局历史与 ID 生成
 * @returns 提交端口
 */
export function createStudioCommitPort(deps: {
  readonly pipeline: UsePipelineReturn;
  readonly paramHistory: UseParamHistoryReturn;
  readonly nextId: () => string;
  readonly now?: () => string;
}): StudioCommitPort {
  const { pipeline, paramHistory } = deps;
  const receipts = new Map<string, CommitReceipt>();
  const now = deps.now ?? (() => new Date().toISOString());

  const currentIdentity = (): CommitExpectation => ({
    sessionId: pipeline.identity.sessionId.value,
    paramsRevision: pipeline.identity.paramsRevision.value,
    resultId: pipeline.identity.resultId.value,
    sourceVersion: `${pipeline.identity.sessionId.value}/${pipeline.identity.paramsRevision.value}/${pipeline.identity.resultId.value}`,
  });

  const matchesExpected = (expected: CommitExpectation): boolean => {
    const live = currentIdentity();
    return (
      live.sessionId === expected.sessionId &&
      live.paramsRevision === expected.paramsRevision &&
      live.resultId === expected.resultId &&
      live.sourceVersion === expected.sourceVersion
    );
  };

  const commitChosen = async (input: CommitChosenInput): Promise<CommitOutcome> => {
    const state = pipeline.state.value;
    if (state.stage !== "ready" && state.stage !== "done") {
      return {
        ok: false,
        code: "PIPELINE_INVALID_TRANSITION",
        message: "当前阶段不能应用全曲，请等待处理或诊断完成。",
        conflict: true,
      };
    }
    if (pipeline.identity.editing.value || pipeline.identity.draft.value) {
      return {
        ok: false,
        code: "AGENT_TRANSACTION_EXPIRED",
        message: "正在编辑参数或存在未保存草稿，请先完成编辑。",
        conflict: true,
      };
    }
    if (!matchesExpected(input.expected)) {
      return {
        ok: false,
        code: "AGENT_TRANSACTION_EXPIRED",
        message: "音频、参数或结果已变化，这份选择已失效，请按当前设置重新试听。",
        conflict: true,
      };
    }
    if (paramsFingerprint(input.params) !== input.paramsFingerprint) {
      return {
        ok: false,
        code: "AGENT_TRANSACTION_EXPIRED",
        message: "所选版本的参数快照不一致，请重新试听。",
        conflict: true,
      };
    }
    const beforeParams = copyParams(state.params);
    const beforeFingerprint = state.processResult?.deterministicFingerprint ?? null;
    let prepared: Awaited<ReturnType<UsePipelineReturn["prepareCommit"]>>;
    try {
      prepared = await pipeline.prepareCommit({
        params: input.params,
        ...(input.signal ? { signal: input.signal } : {}),
        verifyStream: async (result, blob, bitDepth) => {
          await verifyStreamOutput(result, blob, bitDepth);
        },
      });
    } catch (error) {
      if (error instanceof AudioLensError && error.code === "PROCESS_ABORTED") {
        return { ok: false, code: "PROCESS_ABORTED", message: "全曲处理已取消，未改动当前结果。" };
      }
      return {
        ok: false,
        code: error instanceof AudioLensError ? error.code : "WORKER_ERROR",
        message: error instanceof Error ? error.message : "全曲处理失败，未改动当前结果。",
      };
    }
    // 发布会话归属复核：版本/身份必须仍与提交前一致。
    const liveBeforePublish = currentIdentity();
    if (
      !matchesExpected(input.expected) ||
      liveBeforePublish.sessionId !== input.expected.sessionId ||
      pipeline.state.value.stage !== "verifying"
    ) {
      prepared.cancel();
      return {
        ok: false,
        code: "AGENT_TRANSACTION_EXPIRED",
        message: "处理期间音频或参数已变化，本次提交未发布。",
        conflict: true,
      };
    }
    // 无 await 发布段：状态、结果、URL、验证报告、identity 一次切换，随后写入同 ID 历史。
    const published = prepared.publish();
    if (!published) {
      prepared.cancel();
      return {
        ok: false,
        code: "AGENT_TRANSACTION_EXPIRED",
        message: "当前结果已更新，本次提交未发布。",
        conflict: true,
      };
    }
    const transactionId = deps.nextId();
    paramHistory.record(
      "agent",
      input.summary ?? `应用助手方案（${input.candidateId}）到全曲`,
      beforeParams,
      transactionId,
    );
    const afterIdentity = currentIdentity();
    const receipt: CommitReceipt = {
      transactionId,
      candidateId: input.candidateId,
      paramsFingerprint: input.paramsFingerprint,
      beforeParams,
      afterParams: copyParams(input.params),
      changeSet: computeChangeSet(beforeParams, input.params),
      beforeResultFingerprint: beforeFingerprint,
      afterResultFingerprint: prepared.result.deterministicFingerprint,
      verifyReport: prepared.report,
      measurements: { metricsBefore: prepared.result.metricsBefore, metricsAfter: prepared.result.metricsAfter },
      publishedAt: now(),
      sessionId: afterIdentity.sessionId,
      paramsRevision: afterIdentity.paramsRevision,
      resultId: afterIdentity.resultId,
    };
    receipts.set(transactionId, receipt);
    return { ok: true, receipt };
  };

  const validReceipt = (transactionId: string): CommitReceipt | null => {
    const receipt = receipts.get(transactionId);
    if (!receipt) return null;
    const state = pipeline.state.value;
    const identity = currentIdentity();
    if (
      identity.sessionId !== receipt.sessionId ||
      state.stage !== "done" ||
      state.processResult?.deterministicFingerprint !== receipt.afterResultFingerprint ||
      paramsFingerprint(state.params) !== paramsFingerprint(receipt.afterParams) ||
      paramHistory.peekUndoId() !== transactionId
    ) {
      return null;
    }
    return receipt;
  };

  const canUndoCommitted = (transactionId: string): boolean => validReceipt(transactionId) !== null;

  const undoCommitted = (transactionId: string): UndoCommittedOutcome => {
    const receipt = validReceipt(transactionId);
    if (!receipt) {
      return {
        ok: false,
        code: "AGENT_TRANSACTION_EXPIRED",
        message: "这条修改已被后续操作覆盖或已撤销，不能再次撤销。",
      };
    }
    try {
      const undone = paramHistory.undo();
      if (!undone) {
        return { ok: false, code: "AGENT_TRANSACTION_EXPIRED", message: "没有可撤销的全曲修改。" };
      }
      receipts.delete(transactionId);
      return { ok: true, restored: true };
    } catch (error) {
      return {
        ok: false,
        code: "AGENT_ROLLBACK_FAILED",
        message: error instanceof Error ? error.message : "撤销失败",
      };
    }
  };

  return {
    commitChosen,
    undoCommitted,
    canUndoCommitted,
    getReceipt: (transactionId) => receipts.get(transactionId) ?? null,
  };
}

export type { ProcessResult };
