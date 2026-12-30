/**
 * 批次校验与处理：纯只读并行、预览单槽、handoff 单独成批、预算与空转控制。
 */
import type { AgentProtocolStep } from "../protocol";
import { getVnextTool, validateToolInput } from "./catalog";
import type { RunBudgetLike } from "./dispatch-model";
import type { StepsExecution } from "./dispatch-tools";
import type { ActiveRun, DispatchBudget, DispatchDeps, RunOutcome } from "./dispatch-types";
import type { EventKind, EventMeta } from "./events";
import type { RequestState } from "./messages";
import type { RemainingBudget, ToolCallResult, ToolErrorResult } from "./types";
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function errorResult(callId: string, error: Omit<ToolErrorResult, "callId" | "ok">): ToolErrorResult {
  return {
    callId,
    ok: false,
    code: error.code,
    ...(error.field !== undefined ? { field: error.field } : {}),
    ...(error.allowed !== undefined ? { allowed: error.allowed } : {}),
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
  };
}
type BatchOutcome =
  | { readonly kind: "continue"; readonly state: RequestState }
  | { readonly kind: "restart" }
  | { readonly kind: "end"; readonly outcome: RunOutcome };
interface FlowState {
  lastBatch: { key: string; evidence: number; version: string } | null;
  repeatCount: number;
  additionsSinceBatch: number;
  evidenceSeq: number;
}
export function createBatchHandler(ctx: {
  readonly deps: DispatchDeps;
  readonly budget: DispatchBudget;
  readonly counters: {
    decisions: number;
    sends: number;
    toolCalls: number;
    executions: number;
    cacheHits: number;
    dsp: number;
    retriesUsed: number;
    repairsUsed: number;
    compactionsUsed: number;
    fallbacksUsed: number;
  };
  readonly emit: (
    kind: EventKind,
    run: ActiveRun,
    payload: Readonly<Record<string, unknown>>,
    meta?: EventMeta,
  ) => void;
  readonly waitFor: (
    run: ActiveRun,
    payload: Record<string, unknown>,
    terminal?: "waiting" | "completed" | "failed" | "cancelled" | "expired",
  ) => RunOutcome;
  readonly makeOutcome: (
    run: ActiveRun,
    terminal: "waiting" | "completed" | "failed" | "cancelled" | "expired",
    payload: Record<string, unknown>,
  ) => RunOutcome;
  readonly remaining: () => RemainingBudget;
  readonly executeSteps: (
    run: ActiveRun,
    steps: readonly AgentProtocolStep[],
    decisionId: number,
    cachedOnly: boolean,
  ) => Promise<StepsExecution>;
  readonly flow: FlowState;
}) {
  async function rejectBatch(
    run: ActiveRun,
    steps: readonly AgentProtocolStep[],
    decisionId: number,
    state: RequestState,
    preset: (ToolErrorResult | null)[] | null,
    fallbackCode: string,
  ): Promise<{ results: ToolCallResult[]; detail: string }> {
    const results: ToolCallResult[] = steps.map((step, index) => {
      const id = `${decisionId}-${index + 1}-${step.stepId}`;
      const given = preset?.[index];
      if (given) {
        return errorResult(id, {
          code: given.code,
          ...(given.field !== undefined ? { field: given.field } : {}),
          ...(given.allowed !== undefined ? { allowed: given.allowed } : {}),
          retryable: given.retryable ?? true,
        });
      }
      return errorResult(id, { code: fallbackCode, field: "steps", retryable: true });
    });
    for (const result of results) {
      ctx.emit(
        "tool.end",
        run,
        { callId: result.callId, ok: result.ok, code: result.ok ? undefined : result.code, rejected: true },
        { messageId: run.messageId },
      );
    }
    const detail = results
      .filter((entry): entry is ToolErrorResult => !entry.ok)
      .map((entry) => `${entry.callId}:${entry.code}${entry.field ? `@${entry.field}` : ""}`)
      .join("；");
    void state;
    return { results, detail };
  }

  async function handleBatch(
    run: ActiveRun,
    steps: readonly AgentProtocolStep[],
    decisionId: number,
    state: RequestState,
    readOnly: boolean,
    runBudget: RunBudgetLike,
    legacy?: readonly AgentProtocolStep[],
  ): Promise<BatchOutcome> {
    const rem = ctx.remaining();
    const observations = legacy?.filter((step) => isLegacyObservation(step.tool)) ?? [];
    const total = steps.length + observations.length;
    if (readOnly) {
      return {
        kind: "end",
        outcome: ctx.makeOutcome(run, "failed", {
          reason: "read_only_plan",
          errorCode: "READ_ONLY",
          note: "只读请求不允许调用工具，整批零执行。",
        }),
      };
    }
    if (total > rem.calls) {
      return {
        kind: "end",
        outcome: ctx.waitFor(run, {
          reason: "tool_budget_exhausted",
          errorCode: "BATCH_OVER_BUDGET",
          note: `本批 ${total} 项超过剩余工具预算 ${rem.calls}，整批未执行。`,
          canContinue: false,
          toolResults: [],
        }),
      };
    }
    const special = steps.map(
      (step) =>
        getVnextTool(step.tool)?.scheduling === "handoff" ||
        (step.tool === "render_preview" && step.args["present"] === true),
    );
    const anySpecial = special.some(Boolean);
    const validation: (ToolErrorResult | null)[] = steps.map((step) => {
      const checked = validateToolInput(step.tool, step.args, ctx.deps.scope);
      if (checked.ok) return null;
      return {
        callId: "",
        ok: false,
        code: checked.code,
        ...(checked.field !== undefined ? { field: checked.field } : {}),
        ...(checked.allowed !== undefined ? { allowed: checked.allowed } : {}),
        ...(checked.retryable !== undefined ? { retryable: checked.retryable } : {}),
      };
    });
    if (anySpecial && steps.length > 1) {
      const rejected = await rejectBatch(run, steps, decisionId, state, null, "NEEDS_SEPARATE_CALL");
      return rejectedFlow(run, decisionId, state, rejected.results, `本批未执行：${rejected.detail}`, runBudget);
    }
    if (validation.some((entry) => entry !== null)) {
      const rejected = await rejectBatch(run, steps, decisionId, state, validation, "INVALID_ARGS");
      return rejectedFlow(run, decisionId, state, rejected.results, `本批未执行：${rejected.detail}`, runBudget);
    }
    // 整批重复判定：相同工具与实参、事实版本未变、没有新的用户输入。
    const batchKey = stableKey(steps.map((step) => ({ tool: step.tool, args: step.args })));
    const versionAtStart = ctx.deps.tools.version?.() ?? "";
    const sameFacts =
      ctx.flow.lastBatch?.key === batchKey &&
      ctx.flow.lastBatch.evidence === ctx.flow.evidenceSeq &&
      ctx.flow.lastBatch.version === versionAtStart &&
      ctx.flow.additionsSinceBatch === 0;
    if (sameFacts) {
      ctx.flow.repeatCount += 1;
      if (ctx.flow.repeatCount >= 2) {
        return {
          kind: "end",
          outcome: ctx.waitFor(run, {
            reason: "no_progress",
            errorCode: "NO_PROGRESS",
            note: "连续重复相同工具请求且没有新数据，已暂停。可以继续探索、换个方向或到此为止。",
            canContinue: true,
            toolResults: state.toolResults,
          }),
        };
      }
    } else {
      ctx.flow.repeatCount = 0;
    }
    // 接纳批次：计 N 次工具调用（含缓存命中与可恢复参数错误）。
    if (decisionId > 0) {
      runBudget.toolCalls += steps.length;
      ctx.counters.toolCalls += steps.length;
    }
    const execution = await ctx.executeSteps(run, steps, decisionId, sameFacts && ctx.flow.repeatCount === 1);
    if (execution.aborted) {
      if (run.aborted) {
        return {
          kind: "end",
          outcome: ctx.makeOutcome(run, "cancelled", {
            reason: run.abortReason ?? "aborted",
            errorCode: "AGENT_ABORTED",
          }),
        };
      }
      return { kind: "restart" };
    }
    if (execution.newEvidence) ctx.flow.evidenceSeq += 1;
    ctx.flow.lastBatch = { key: batchKey, evidence: ctx.flow.evidenceSeq, version: versionAtStart };
    ctx.flow.additionsSinceBatch = 0;
    const nextState: RequestState = { ...state, toolResults: execution.results };
    const note = sameFacts && ctx.flow.repeatCount === 1 ? "本次没有新数据" : null;
    if (anySpecial) {
      const first = execution.results[0];
      if (!first?.ok) {
        // 整批候选无效且仍可修正：回填结构化失败，由模型自行调整（不自动换默认方案）。
        const code = first?.code ?? "TOOL_FAILED";
        const clipLevelFailure = code.startsWith("CLIP_");
        if (
          !clipLevelFailure &&
          decisionId > 0 &&
          (!legacy || steps[0]?.tool !== "render_preview") &&
          ctx.remaining().decisions > 0 &&
          ctx.remaining().sends > 0 &&
          ctx.deps.scope !== "live"
        ) {
          const failures = execution.results.filter((entry): entry is ToolErrorResult => !entry.ok);
          const detail = failures.map((entry) => `${entry.code}${entry.field ? `@${entry.field}` : ""}`).join("；");
          ctx.emit(
            "phase",
            run,
            { stage: "tool", label: `本批未生效：${detail}`, decisionId },
            { messageId: run.messageId },
          );
          return { kind: "continue", state: nextState };
        }
        const failNote =
          code === "CLIP_SELECTION_TOO_LONG"
            ? String((first?.allowed as { reason?: string })?.reason ?? "选区过长，请缩短后再试听。")
            : code === "CLIP_NEEDS_LOCATION"
              ? "自动选段没有找到合适位置。请在波形上拖出 4–20 秒区间，或直接告诉我从第几秒开始试听。"
              : code === "CLIP_NO_SIGNAL"
                ? "自动选段在这些位置没有探测到足够声音。请指定一个有音乐的秒数区间。"
                : code === "CLIP_INVALID_SELECTION"
                  ? "当前选区超出音频范围或长度无效。请重新拖选区间或告诉我有效秒数。"
                  : `未能生成可用方案（${code}），原声与上一轮可用版本已保留。可以换个方向或调整保护条件后重试。`;
        return {
          kind: "end",
          outcome: ctx.waitFor(run, {
            reason: "candidate_failed",
            errorCode: code,
            note: failNote,
            toolResults: execution.results,
            canContinue: false,
          }),
        };
      }
      const results = [...execution.results];
      if (steps[0]?.tool === "render_preview") {
        // 旧协议的结果依赖只能绑定本次成功渲染的片段，绝不引用全曲或上轮结果。
        const ref = first.scopeRef;
        if (ref && observations.length) {
          const reads = observations.map((step) => ({
            ...step,
            args: step.tool === "compare_metrics" ? { left: "clip", right: ref } : { ref },
          }));
          runBudget.toolCalls += reads.length;
          ctx.counters.toolCalls += reads.length;
          for (const read of reads) {
            const observed = await ctx.executeSteps(run, [read], decisionId, false);
            if (observed.aborted) return { kind: "restart" };
            results.push(...observed.results);
          }
        }
        const data =
          typeof first.data === "object" && first.data !== null ? (first.data as Record<string, unknown>) : {};
        ctx.emit(
          "candidate.ready",
          run,
          { ...data, decisionId, ...(first.scopeRef ? { scopeRef: first.scopeRef } : {}) },
          {
            messageId: run.messageId,
            stepId: steps[0].stepId,
            ...(first.scopeRef ? { candidateId: first.scopeRef } : {}),
          },
        );
        // present=true 是终止批次：模型省略 reply 时补一条基于真实渲染结果的事实说明，避免空白回复块。
        if (decisionId > 0 && !state.previousReply.trim()) {
          const count = Array.isArray(data.candidates)
            ? data.candidates.filter((entry) => (entry as { status?: string } | null)?.status === "ready").length
            : 1;
          const clipRange = (data.clip as { rangeLabel?: string } | undefined)?.rangeLabel ?? "";
          const fallbackReply = `已在当前片段准备好 ${Math.max(1, count)} 版试听${clipRange ? `（${clipRange}）` : ""}。本轮未修改全曲，请先试听原声与候选，再决定是否选择。`;
          ctx.emit(
            "message.final",
            run,
            { text: fallbackReply, decisionId, toolOnly: false },
            { messageId: run.messageId },
          );
        }
      }
      return {
        kind: "end",
        outcome: ctx.waitFor(run, {
          reason: steps[0]?.tool === "render_preview" ? "audition" : "handoff",
          ...(note ? { note } : {}),
          toolResults: results,
          canContinue: true,
        }),
      };
    }
    if (note) {
      ctx.emit("phase", run, { stage: "tool", label: note, decisionId }, { messageId: run.messageId });
    }
    return { kind: "continue", state: nextState };
  }

  /** 被拒绝批次：预算未耗尽时回填结构化失败让模型自行修正，否则让出控制。 */
  function rejectedFlow(
    run: ActiveRun,
    _decisionId: number,
    state: RequestState,
    results: readonly ToolCallResult[],
    note: string,
    runBudget: RunBudgetLike,
  ): BatchOutcome {
    if (
      _decisionId > 0 &&
      ctx.remaining().decisions > 0 &&
      ctx.remaining().sends > 0 &&
      ctx.deps.scope !== "live" &&
      runBudget.sends > 0
    ) {
      return { kind: "continue", state: { ...state, toolResults: results } };
    }
    return {
      kind: "end",
      outcome: ctx.waitFor(run, {
        reason: "batch_rejected",
        errorCode: "INVALID_ARGS",
        note,
        toolResults: results,
        canContinue: false,
      }),
    };
  }

  return { handleBatch };
}

const isLegacyObservation = (name: string) => ["compare_metrics", "evaluate_goal", "evaluate_result"].includes(name);

function legacyReads(steps: readonly AgentProtocolStep[]) {
  return steps
    .filter((step) => getVnextTool(step.tool)?.scheduling === "read" && !isLegacyObservation(step.tool))
    .map((step) => {
      const args = { ...step.args };
      if (args.fileId === "current") delete args.fileId;
      if (["measure_audio", "diagnose_audio"].includes(step.tool) && (args.scope === "full" || !args.scope))
        args.scope = "source";
      return { ...step, args };
    });
}

export const convertLegacySteps = (
  mode: "direct" | "suggest" | "confirm",
  steps: readonly AgentProtocolStep[],
): { readonly steps: AgentProtocolStep[] } | { readonly reason: string } => {
  const handoff = steps.find((step) => getVnextTool(step.tool)?.scheduling === "handoff");
  if (handoff && mode !== "suggest") {
    if (steps.length !== 1) return { steps: [...steps] };
    const args = handoff.tool === "export_audio" ? {} : { transactionId: handoff.args.transactionId };
    return { steps: [{ ...handoff, args }] };
  }
  if (mode === "suggest") {
    const reads = legacyReads(steps);
    return reads.length ? { steps: reads } : { reason: "legacy_suggest" };
  }
  const params: Record<string, unknown> = {};
  for (const step of steps) {
    if (step.tool !== "apply_params") continue;
    const raw = step.args["params"];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      params[key] = value;
    }
  }
  const reads = legacyReads(steps);
  if (!Object.keys(params).length) {
    return reads.length ? { steps: reads } : { reason: "legacy_noop" };
  }
  // 旧 apply_params 仅转换为候选；结果类旧步骤不触发整曲写入。
  const preview: AgentProtocolStep = {
    stepId: steps.find((step) => step.tool === "apply_params")?.stepId ?? "legacy-preview",
    tool: "render_preview",
    args: { variants: [{ params }], present: true },
    reason: "",
    requiresApproval: false,
  };
  return { steps: [preview] };
};
