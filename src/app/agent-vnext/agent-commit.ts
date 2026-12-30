import { computeChangeSet } from "../../core/agent/direct";
import { evaluateGoal } from "../../core/agent/goals";
import { addApproval, addAudit, addTransaction, markTransactionUndone } from "../../core/agent/session";
import type { AgentEvaluation, AgentTransaction } from "../../core/agent/types";
import { paramsFingerprint } from "../../core/agent/vnext/candidates";
import { executeApprovedTool, isApprovalActive } from "../agent-approval";
import type { CommitOutcome, UndoCommittedOutcome } from "../studio-commit";
import type { AgentRounds } from "./agent-rounds";
import type { AgentRuntime } from "./agent-runtime";
import type { AgentState } from "./agent-state";

export function createAgentCommit(
  {
    session,
    progress,
    error,
    lastEvaluation,
    pending,
    toolCards,
    approvals,
    activeRound,
    rounds,
    committedTokens,
    roundMeta,
    now,
    scope,
    say,
    updateRound,
    getRound,
    updateProgress,
    audit,
    recordTool,
    stage,
    deps,
    task,
  }: AgentState,
  { expectationNow }: AgentRounds,
  { toolPort, dispatch, rememberCommit, dialogue }: AgentRuntime,
) {
  const commitCandidate = async (candidateId: string): Promise<CommitOutcome> => {
    const fail = (code: string, message: string, conflict = false): CommitOutcome => ({
      ok: false,
      code,
      message,
      ...(conflict ? { conflict: true } : {}),
    });
    const round =
      rounds.value.find((entry) => entry.candidates.some((candidate) => candidate.id === candidateId)) ?? null;
    if (!round) return fail("AGENT_TRANSACTION_EXPIRED", "找不到这份试听版本，请重新试听。", true);
    const view = getRound(round.roundId)!;
    const meta = roundMeta.get(round.roundId);
    const candidate = view.candidates.find((entry) => entry.id === candidateId);
    if (!candidate || candidate.status !== "ready")
      return fail("AGENT_TRANSACTION_EXPIRED", "该版本不可用，不能应用到全曲。", true);
    const token = `${round.roundId}:${candidateId}`;
    if (
      task.committing ||
      view.rejected ||
      view.inaudible ||
      !view.active ||
      view.stale ||
      !view.canCommit ||
      view.commitState === "committed" ||
      committedTokens.has(token)
    ) {
      return fail("AGENT_TRANSACTION_EXPIRED", "这份选择已失效或已经使用过，请按当前设置重新试听。", true);
    }
    if (!deps.studioCommit) return fail("AGENT_TOOL_FAILED", "当前宿主未接入全曲提交。");
    if (!meta || !meta.expectation) return fail("AGENT_TRANSACTION_EXPIRED", "缺少本轮的版本快照，请重新试听。", true);
    const currentExpectation = expectationNow();
    const candidateMeta = toolPort.getCandidateMeta(candidateId);
    const fingerprintNow = candidateMeta ? paramsFingerprint(candidateMeta.effective) : null;
    if (
      !currentExpectation ||
      currentExpectation.sessionId !== meta.expectation.sessionId ||
      currentExpectation.paramsRevision !== meta.expectation.paramsRevision ||
      currentExpectation.resultId !== meta.expectation.resultId ||
      currentExpectation.sourceVersion !== meta.expectation.sourceVersion ||
      !candidateMeta ||
      candidateMeta.roundId !== view.roundId ||
      candidateMeta.generation !== meta.info.base.sourceVersion ||
      candidateMeta.base.chain !== meta.info.base.chain ||
      candidateMeta.clipId !== view.clipId ||
      fingerprintNow !== candidate.paramsFingerprint
    ) {
      updateRound(round.roundId, { stale: true, active: false, canCommit: false });
      return fail("AGENT_TRANSACTION_EXPIRED", "音频、参数或结果已变化，这份选择已失效，请按当前设置重新试听。", true);
    }
    if (activeRound.value?.roundId !== view.roundId || view.selectedId !== candidateId)
      return fail("AGENT_TRANSACTION_EXPIRED", "请在当前轮选择要应用的版本。", true);
    // 先锁定一次性动作并进入处理状态。
    committedTokens.add(token);
    task.committing = true;
    const controller = new AbortController();
    task.commitController = controller;
    const roundNumber = view.roundNumber;
    const slot = candidate.slot;
    updateRound(round.roundId, { commitState: "committing", canCommit: false });
    updateProgress("executing", `正在把第 ${roundNumber} 轮方案 ${slot} 应用到全曲`, 1, true);
    dispatch.hub.emit(
      "commit.requested",
      task.runSeq,
      0,
      { roundId: round.roundId, candidateId, transactionId: null },
      { candidateId },
    );
    const effectiveParams = candidateMeta.effective;
    task.suppressScopeWatch = true;
    try {
      const outcome = await deps.studioCommit.commitChosen({
        candidateId,
        params: effectiveParams,
        signal: controller.signal,
        paramsFingerprint: candidate.paramsFingerprint,
        expected: meta.expectation,
        summary: `应用第 ${roundNumber} 轮方案 ${slot} 到全曲`,
      });
      if (!outcome.ok) {
        dispatch.hub.emit(
          "commit.receipt",
          task.runSeq,
          0,
          { ok: false, code: outcome.code, candidateId },
          { candidateId },
        );
        updateRound(round.roundId, { commitState: "failed", stale: true, canCommit: false });
        progress.value = null;
        error.value = outcome.code === "WORKER_ERROR" ? "AGENT_TOOL_FAILED" : outcome.code;
        say(`全曲处理未发布：${outcome.message} 原结果保持不变，可以按当前设置重新试听后再应用。`);
        return outcome;
      }
      const receipt = outcome.receipt;
      task.lastCommittedTxn = receipt.transactionId;
      const verify = receipt.verifyReport;
      const measured = receipt.measurements;
      const target = meta.info.goal;
      const evaluation: AgentEvaluation =
        measured && target?.measurable
          ? evaluateGoal(
              target,
              measured.metricsBefore,
              measured.metricsAfter,
              receipt.transactionId,
              0,
              receipt.publishedAt,
            )
          : {
              transactionId: receipt.transactionId,
              goal: {
                type: "custom",
                target: {},
                tolerance: {},
                constraints: [],
                priority: "primary",
                userText: "",
                measurable: false,
              },
              before: {},
              after: {},
              delta: {},
              success:
                verify.overallStatus === "pass" ? "met" : verify.overallStatus === "warn" ? "partial" : "not_met",
              confidence: 1,
              reasons: verify.metrics.map(
                (metric) => `${metric.label} ${metric.before}→${metric.after}${metric.unit}（${metric.status}）`,
              ),
              metrics: verify.metrics.map((metric) => ({
                metric: metric.key,
                before: metric.before,
                after: metric.after,
                delta: metric.delta,
                target: null,
                tolerance: null,
                passed: metric.status !== "fail",
                warning: metric.status === "warn",
              })),
              guardrails: [],
              iteration: 0,
              evaluatedAt: receipt.publishedAt,
            };
      lastEvaluation.value = evaluation;
      const transaction: AgentTransaction = {
        transactionId: receipt.transactionId,
        source: "agent",
        beforeParams: receipt.beforeParams,
        afterParams: receipt.afterParams,
        beforeResultFingerprint: receipt.beforeResultFingerprint,
        afterResultFingerprint: receipt.afterResultFingerprint,
        changeSet: computeChangeSet(receipt.beforeParams, receipt.afterParams),
        startedAt: now(),
        appliedAt: receipt.publishedAt,
        undoAvailable: true,
        evaluation,
        auditEntries: [],
        iteration: 0,
      };
      session.value = addTransaction(session.value, transaction);
      if (target?.userText && deps.gateway?.enabled) rememberCommit(transaction, target.userText);
      session.value = addAudit(session.value, {
        id: `audit-${Date.now().toString(36)}`,
        timestamp: now(),
        actor: "user",
        action: "confirm",
        detail: `点击应用第 ${roundNumber} 轮方案 ${slot} 到全曲`,
        transactionId: receipt.transactionId,
      });
      rounds.value = rounds.value.map((entry) =>
        entry.roundId === round.roundId
          ? {
              ...entry,
              commitState: "committed",
              transactionId: receipt.transactionId,
              appliedToWhole: true,
              canCommit: false,
              selectedId: candidateId,
            }
          : { ...entry, canCommit: false, stale: true, active: false },
      );
      dispatch.hub.emit(
        "commit.receipt",
        task.runSeq,
        0,
        { ok: true, candidateId, transactionId: receipt.transactionId },
        { candidateId, txnId: receipt.transactionId },
      );
      dispatch.setAwaiting(false);
      progress.value = null;
      stage("done", "已应用到全曲");
      const metricsLine = receipt.verifyReport.metrics
        .slice(0, 3)
        .map((metric) => `${metric.label} ${metric.before}→${metric.after}${metric.unit}`)
        .join("，");
      say(
        `已把第 ${roundNumber} 轮方案 ${slot} 应用到全曲并完成真实复测（${metricsLine}）。全局历史与事务卡共享同一记录，可撤销一次；导出请另行确认。`,
      );
      return outcome;
    } finally {
      task.suppressScopeWatch = false;
      task.committing = false;
      task.commitController = null;
      progress.value = null;
    }
  };

  const undoCommitted = (transactionId: string): UndoCommittedOutcome => {
    if (task.committing) return { ok: false, code: "AGENT_TOOL_FAILED", message: "正在处理或撤销中，请稍候。" };
    if (!deps.studioCommit) return { ok: false, code: "AGENT_TOOL_FAILED", message: "当前宿主未接入撤销端口。" };
    task.suppressScopeWatch = true;
    try {
      const outcome = deps.studioCommit.undoCommitted(transactionId);
      if (!outcome.ok) {
        say(outcome.message);
        return outcome;
      }
      session.value = markTransactionUndone(session.value, transactionId);
      dialogue.reset();
      lastEvaluation.value = null;
      rounds.value = rounds.value.map((round) =>
        round.transactionId === transactionId
          ? { ...round, commitState: "idle", appliedToWhole: false, stale: true, canCommit: false, active: false }
          : round,
      );
      if (task.lastCommittedTxn === transactionId) task.lastCommittedTxn = null;
      audit("rollback", `撤销全曲事务 ${transactionId}`, transactionId);
      say("已撤销本次全曲修改。原处理结果与参数不再一致，已标记失效；重新处理后可导出。");
      return outcome;
    } finally {
      task.suppressScopeWatch = false;
    }
  };

  // ---------- 旧接口兼容 ----------
  const approve = async (): Promise<void> => {
    if (!pending.value) return;
    pending.value = null;
  };
  const reject = (): void => {
    if (!pending.value) return;
    pending.value = null;
    say("已拒绝本次方案，未修改任何参数。");
  };
  const finishApproval = (token: string): void => {
    task.approvalScopes.delete(token);
    toolCards.value = toolCards.value.filter((card) => card.id !== token);
    dispatch.setAwaiting(
      Boolean(activeRound.value) || approvals.value.some((item) => isApprovalActive(item, Date.now())),
    );
  };
  const approveDestructive = async (token: string): Promise<void> => {
    const request = approvals.value.find((entry) => entry.token === token);
    if (!request || !isApprovalActive(request, Date.now())) {
      error.value = "AGENT_APPROVAL_REQUIRED";
      say("该确认已过期或已使用，请重新发起请求。");
      return;
    }
    if (task.approvalScopes.get(token) !== scope()) {
      approvals.value = approvals.value.map((entry) =>
        entry.token === token ? { ...entry, consumed: true, decision: "rejected" } : entry,
      );
      say("当前音频或参数已变化，原确认已失效；未执行任何操作。");
      return;
    }
    approvals.value = approvals.value.map((entry) =>
      entry.token === token ? { ...entry, consumed: true, decision: "approved" } : entry,
    );
    session.value = addApproval(session.value, { token, tool: request.tool, approved: true });
    audit("confirm", `确认操作 ${request.tool}`, null);
    finishApproval(token);
    if (request.tool === "rollback_params") {
      const transactionId = typeof request.args["transactionId"] === "string" ? request.args["transactionId"] : "";
      const result = undoCommitted(transactionId);
      recordTool({
        tool: "rollback_params",
        stepId: request.stepId ?? request.tool,
        durationMs: 0,
        argsSummary: request.summary,
        resultSummary: result.ok ? "已撤销该事务" : result.message,
        ok: result.ok,
        errorCode: result.ok ? null : result.code,
      });
      return;
    }
    const trace = await executeApprovedTool(request, deps.exportAudio);
    recordTool({ ...trace, stepId: trace.stepId ?? token });
    error.value = trace.errorCode;
    say(trace.ok ? `${trace.resultSummary}。` : `操作失败：${trace.resultSummary}。未重复消费令牌。`);
  };
  const rejectDestructive = (token: string): void => {
    const request = approvals.value.find((entry) => entry.token === token);
    if (!request || request.consumed) return;
    approvals.value = approvals.value.map((entry) =>
      entry.token === token ? { ...entry, consumed: true, decision: "rejected" } : entry,
    );
    session.value = addApproval(session.value, { token, tool: request.tool, approved: false });
    audit("reject", `拒绝操作 ${request.tool}`, null);
    finishApproval(token);
    say(`已拒绝 ${request.tool}，未执行任何写入。`);
  };

  const undoLegacy = (transactionId: string): void => {
    const outcome = undoCommitted(transactionId);
    void outcome;
  };

  return { commitCandidate, undoCommitted, approve, reject, approveDestructive, rejectDestructive, undoLegacy };
}
export type AgentCommit = ReturnType<typeof createAgentCommit>;
