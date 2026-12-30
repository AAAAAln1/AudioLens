/**
 * 单次模型请求调度：发送、重试、修复、413 精简与整包降级。
 */
import type { GatewayMessage } from "../../llm/gateway";
import { parseAgentProtocol, type AgentProtocolResponse } from "../protocol";
import type { DispatchBudget, DispatchDeps, ModelAttemptResult, ModelPhase } from "./dispatch-types";
import type { EventKind, EventMeta } from "./events";
import { buildRepairMessages, compactMessages, fitMessages } from "./messages";
import type { DispatchCounters } from "./types";

export interface DispatchedRun {
  readonly id: number;
  readonly messageId: string;
  readonly generation: number;
  attemptAbort: AbortController | null;
  aborted: boolean;
  restartRequested: boolean;
}
export interface RunBudgetLike {
  decisions: number;
  sends: number;
  toolCalls: number;
  retriesUsed: number;
  repairsUsed: number;
  compactionsUsed: number;
  fallbacksUsed: number;
}
const PHASE_LABELS: Record<ModelPhase, { stage: ModelPhase; label: string }> = {
  request: { stage: "request", label: "正在等待模型回复" },
  retry: { stage: "retry", label: "请求暂时失败，准备重试" },
  repair: { stage: "repair", label: "正在修复模型回复格式" },
  compact: { stage: "compact", label: "上下文过长，正在精简" },
  fallback: { stage: "fallback", label: "正在改用完整回复" },
  proposing: { stage: "proposing", label: "正在检查参数" },
  reasoning: { stage: "reasoning", label: "深度思考中" },
  full: { stage: "full", label: "正在接收完整回复" },
};
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}
export function createModelRequester(ctx: {
  readonly deps: DispatchDeps;
  readonly budget: DispatchBudget;
  readonly maxSends: number;
  readonly counters: DispatchCounters;
  readonly emit: (
    kind: EventKind,
    run: DispatchedRun,
    payload: Readonly<Record<string, unknown>>,
    meta?: EventMeta,
  ) => void;
}) {
  const { deps, budget, maxSends, counters, emit } = ctx;
  return async function requestModel(
    run: DispatchedRun,
    baseMessages: readonly GatewayMessage[],
    decisionId: number,
    signal: AbortSignal,
    runBudget: RunBudgetLike,
    scope = deps.scope,
    hasAudio = false,
  ): Promise<
    | { kind: "ok"; response: AgentProtocolResponse; content: string; requestId: string }
    | { kind: "restart" }
    | { kind: "aborted" }
    | { kind: "failed"; code: string; message: string }
  > {
    const transport = deps.transport;
    if (!transport?.configured) return { kind: "failed", code: "LLM_UNAVAILABLE", message: "模型未配置" };
    let current = fitMessages(baseMessages);
    let repairing = false;
    let compacted = false;
    let stream = true;
    let visible = false;
    let retriesLeft = Math.max(0, budget.maxRetries - runBudget.retriesUsed);
    let attemptId = 0;
    for (;;) {
      if (run.aborted || signal.aborted) return { kind: "aborted" };
      if (run.restartRequested) return { kind: "restart" };
      if (runBudget.sends >= maxSends) {
        return { kind: "failed", code: "AGENT_SEND_LIMIT", message: "已达到本次发送上限" };
      }
      attemptId += 1;
      runBudget.sends += 1;
      counters.sends += 1;
      const requestId = deps.nextRequestId?.() ?? `req-${run.id}-${decisionId}-${attemptId}`;
      const attempt = new AbortController();
      const forward = (): void => attempt.abort();
      signal.addEventListener("abort", forward, { once: true });
      run.attemptAbort = attempt;
      const phase = (name: ModelPhase): void => {
        if (run.restartRequested || run.aborted) return;
        emit(
          "phase",
          run,
          { ...PHASE_LABELS[name], attempt: attemptId, decisionId },
          { messageId: run.messageId, requestId },
        );
      };
      phase("request");
      let result: ModelAttemptResult;
      try {
        result = await transport.send(current, {
          decisionId,
          attemptId,
          requestId,
          signal: attempt.signal,
          stream,
          onDelta: (text) => {
            if (!text || run.aborted || run.restartRequested) return;
            visible = true;
            emit("reply.delta", run, { text, decisionId, attemptId }, { messageId: run.messageId, requestId });
          },
          onPhase: phase,
        });
      } catch {
        result = { kind: "error", code: "LLM_UNAVAILABLE", retryable: true };
      } finally {
        signal.removeEventListener("abort", forward);
        if (run.attemptAbort === attempt) run.attemptAbort = null;
      }
      if (run.aborted || signal.aborted) return { kind: "aborted" };
      if (run.restartRequested) return { kind: "restart" };
      if (result.kind === "aborted") return { kind: "aborted" };
      if (result.kind === "error") {
        if (visible || result.visibleBody) {
          // 已显示过部分正文后中断：只保留已证实状态（标“回复中断 · 未执行”），不自动重试或换路径。
          return { kind: "failed", code: result.code, message: result.code };
        }
        const status = result.status;
        const transient =
          result.retryable === true ||
          (result.retryable === undefined &&
            (status === undefined || status === 408 || status === 429 || (status ?? 0) >= 500));
        if (
          result.refusedStream &&
          stream &&
          !visible &&
          runBudget.toolCalls === 0 &&
          deps.scope !== "live" &&
          retriesLeft > 0
        ) {
          // 整包降级与网络重试共用重试预算，且只尝试一次。
          retriesLeft -= 1;
          runBudget.retriesUsed += 1;
          runBudget.fallbacksUsed += 1;
          counters.retriesUsed += 1;
          counters.fallbacksUsed += 1;
          stream = false;
          phase("fallback");
          continue;
        }
        if (status === 413 && !compacted && runBudget.compactionsUsed < 1) {
          compacted = true;
          runBudget.compactionsUsed += 1;
          counters.compactionsUsed += 1;
          current = compactMessages(current);
          phase("compact");
          continue;
        }
        if (transient && retriesLeft > 0) {
          retriesLeft -= 1;
          runBudget.retriesUsed += 1;
          counters.retriesUsed += 1;
          phase("retry");
          await (deps.sleep ?? delay)(
            Math.min(8000, (deps.retryDelayMs ?? 250) * 2 ** (budget.maxRetries - retriesLeft - 1)),
            signal,
          );
          continue;
        }
        return { kind: "failed", code: result.code, message: status ? `HTTP ${status}` : result.code };
      }
      const parsed = parseAgentProtocol(result.content);
      if (parsed.ok) {
        return { kind: "ok", response: parsed.value, content: result.content, requestId };
      }
      if (!repairing && runBudget.repairsUsed < 1 && runBudget.sends < maxSends) {
        phase("repair");
        repairing = true;
        runBudget.repairsUsed += 1;
        counters.repairsUsed += 1;
        visible = false;
        emit("reply.reset", run, { decisionId, attemptId }, { messageId: run.messageId, requestId });
        current = fitMessages(buildRepairMessages(current, result.content, parsed.errors, scope, hasAudio), true);
        continue;
      }
      return { kind: "failed", code: "LLM_PARSE_FAILED", message: parsed.errors.slice(0, 3).join("；") };
    }
  };
}
