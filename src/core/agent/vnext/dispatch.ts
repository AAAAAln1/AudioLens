import type { GatewayMessage } from "../../llm/gateway";
import { type AgentProtocolResponse, type AgentProtocolStep } from "../protocol";
import { convertLegacySteps, createBatchHandler } from "./dispatch-batch";
import { createModelRequester } from "./dispatch-model";
import { createToolRunner } from "./dispatch-tools";
import {
  createActiveRun,
  createDispatchBudget,
  type ActiveRun,
  type DispatchDeps,
  type DispatchSession,
  type RunOutcome,
  type SubmitOptions,
  type ToolInvokeOutcome,
} from "./dispatch-types";
import { createEventHub, type EventKind, type EventMeta, type RunState, type RunTerminal } from "./events";
import {
  buildProtocolUserMessage,
  buildSystemMessage,
  claimsUnrenderedPreview,
  fitMessages,
  sanitizeText,
  type RequestState,
} from "./messages";
import { emptyCounters, type DispatchCounters, type RemainingBudget, type ToolCallResult } from "./types";
export type * from "./dispatch-types";
export type { EventHub, RunEvent, RunState, RunTerminal } from "./events";
export function createDispatchSession(deps: DispatchDeps): DispatchSession {
  const budget = createDispatchBudget(deps.budget);
  const maxSends = budget.maxIterations + budget.maxRetries + 2;
  const sessionId = deps.sessionId ?? `session-${Date.now().toString(36)}`;
  const clock = deps.now ?? (() => Date.now());
  const hub = createEventHub(sessionId, clock);
  const counters: DispatchCounters = emptyCounters();
  // 单次运行预算：用户主动继续时重新分配；累计计数器仅用于核对。
  let runBudget = emptyCounters();
  const queue: string[] = [];
  let runSeq = 0;
  let active: ActiveRun | null = null;
  let awaiting = false;
  let queuePaused = false;
  let cache = new Map<string, ToolCallResult>();
  const inflight = new Map<string, Promise<ToolInvokeOutcome>>();
  const flow: {
    lastBatch: { key: string; evidence: number; version: string } | null;
    repeatCount: number;
    additionsSinceBatch: number;
    evidenceSeq: number;
  } = { lastBatch: null, repeatCount: 0, additionsSinceBatch: 0, evidenceSeq: 0 };
  const emit = (
    kind: EventKind,
    run: { id: number; generation: number } | null,
    payload: Readonly<Record<string, unknown>>,
    meta?: EventMeta,
  ): void => {
    const event = hub.emit(kind, run?.id ?? runSeq, run?.generation ?? 0, payload, meta);
    try {
      deps.onEvent?.(event);
    } catch {
      // 观察者异常不得影响调度。
    }
  };
  const portVersion = (): string => {
    try {
      return deps.tools.version?.() ?? "";
    } catch {
      return "";
    }
  };
  const currentState = (): RunState => {
    if (active) return active.aborted ? "settling" : "running";
    return awaiting ? "waiting" : "idle";
  };
  const remaining = (): RemainingBudget => ({
    decisions: Math.max(0, budget.maxIterations - runBudget.decisions),
    calls: Math.max(0, budget.maxToolCalls - runBudget.toolCalls),
    sends: Math.max(0, maxSends - runBudget.sends),
  });
  const makeOutcome = (run: ActiveRun, terminal: RunTerminal, payload: Record<string, unknown>): RunOutcome => {
    emit("run.end", run, { terminal, ...payload });
    return {
      runId: run.id,
      messageId: run.messageId,
      terminal,
      reason: typeof payload["reason"] === "string" ? payload["reason"] : null,
      errorCode: typeof payload["errorCode"] === "string" ? payload["errorCode"] : null,
      response: (payload["response"] as AgentProtocolResponse | undefined) ?? null,
      toolResults: (payload["toolResults"] as readonly ToolCallResult[] | undefined) ?? [],
      counters: { ...counters },
      ...(typeof payload["note"] === "string" ? { note: payload["note"] } : {}),
    };
  };
  const waitFor = (run: ActiveRun, payload: Record<string, unknown>, terminal: RunTerminal = "waiting"): RunOutcome => {
    awaiting = true;
    emit("awaiting.input", run, {
      reason: payload["reason"] ?? "decision",
      ...(payload["note"] !== undefined ? { note: payload["note"] } : {}),
      ...(payload["canContinue"] !== undefined ? { canContinue: payload["canContinue"] } : {}),
    });
    return makeOutcome(run, terminal, payload);
  };
  const requestModel = createModelRequester({ deps, budget, maxSends, counters, emit });
  const { executeSteps } = createToolRunner({
    emit,
    tools: deps.tools,
    clock,
    counters,
    portVersion,
    getCache: () => cache,
    getInflight: () => inflight,
  });
  const { handleBatch } = createBatchHandler({
    deps,
    budget,
    counters,
    emit,
    waitFor,
    makeOutcome,
    remaining,
    executeSteps,
    flow,
  });
  async function executeRun(run: ActiveRun, text: string, options: SubmitOptions): Promise<RunOutcome> {
    let readOnly = options.readOnly === true || deps.scope === "consult";
    if (options.local || !deps.transport?.configured) {
      let local = options.local;
      if (!local) {
        return makeOutcome(run, "failed", {
          reason: "no_model",
          errorCode: "LLM_UNAVAILABLE",
          note: "模型未配置，未生成任何计划。",
        });
      }
      // 同一运行内重新规划。旧渲染释放执行槽后才读取最新约束，停止或失效绝不重启。
      for (;;) {
        if (run.aborted) return makeOutcome(run, "cancelled", { reason: run.abortReason, errorCode: "AGENT_ABORTED" });
        if (run.pendingAdditions.length) {
          run.pendingAdditions = [];
          run.restartRequested = false;
          run.generation++;
          local = deps.replanLocal?.() ?? { reply: "要求已更新，请重新选择试听方向。" };
        }
        if (local.reply) {
          emit(
            "message.final",
            run,
            { text: local.reply, decisionId: 0, toolOnly: false },
            { messageId: run.messageId },
          );
        }
        const steps: AgentProtocolStep[] = (local.steps ?? []).map((step, index) => ({
          stepId: `local-${index + 1}`,
          tool: step.tool,
          args: step.args,
          reason: "",
          requiresApproval: false,
        }));
        const response: AgentProtocolResponse = {
          reply: local.reply,
          goal: null,
          plan: steps.length ? { mode: "tools", steps } : null,
        };
        const state: RequestState = { text, additions: [], toolResults: [], previousReply: "", remaining: remaining() };
        if (!steps.length) return makeOutcome(run, "completed", { response, toolResults: [] });
        const batch = await handleBatch(run, steps, 0, state, readOnly || !!deps.isReadOnly?.(), runBudget);
        if (batch.kind === "end") return batch.outcome;
        if (batch.kind === "restart") continue;
        return makeOutcome(run, "completed", { response, toolResults: batch.state.toolResults });
      }
    }
    let scope = readOnly ? "consult" : deps.scope;
    let claimNudgeUsed = false;
    const conversation: GatewayMessage[] = [
      { role: "system", content: buildSystemMessage(scope, deps.context, options.hasAudio) },
      ...(deps.context.history?.(readOnly) ?? []),
    ];
    let state: RequestState = {
      hasAudio: Boolean(options.hasAudio),
      text,
      additions: [],
      toolResults: [],
      previousReply: "",
      remaining: remaining(),
    };
    for (;;) {
      if (run.aborted || run.controller.signal.aborted) {
        return makeOutcome(run, "cancelled", { reason: run.abortReason ?? "aborted", errorCode: "AGENT_ABORTED" });
      }
      if (runBudget.decisions >= budget.maxIterations) {
        return waitFor(run, {
          reason: "max_iterations",
          note: "已达到本次探索上限，可以继续探索或到此为止。",
          canContinue: true,
          toolResults: state.toolResults,
        });
      }
      if (runBudget.sends >= maxSends) {
        return waitFor(run, {
          reason: "send_limit",
          errorCode: "AGENT_SEND_LIMIT",
          note: "已达到本次发送上限，可以继续探索或到此为止。",
          canContinue: true,
          toolResults: state.toolResults,
        });
      }
      if (run.pendingAdditions.length > 0) {
        state = { ...state, additions: [...state.additions, ...run.pendingAdditions] };
        run.pendingAdditions = [];
        run.generation++;
        if (!readOnly && deps.isReadOnly?.()) {
          readOnly = true;
          scope = "consult";
          conversation.splice(0, conversation.length, {
            role: "system",
            content: buildSystemMessage(scope, deps.context, options.hasAudio),
          });
          state = { ...state, toolResults: [], previousReply: "" };
        }
      }
      run.restartRequested = false;
      state = { ...state, remaining: remaining() };
      const user = buildProtocolUserMessage(scope, deps.context, state);
      if (run.pendingAdditions.length || run.aborted) continue;
      const messages = fitMessages([...conversation, user]);
      runBudget.decisions += 1;
      counters.decisions += 1;
      const decisionId = runBudget.decisions;
      if (decisionId > 1) emit("reply.reset", run, { decisionId }, { messageId: run.messageId });
      const outcome = await requestModel(
        run,
        messages,
        decisionId,
        run.controller.signal,
        runBudget,
        scope,
        options.hasAudio,
      );
      if (outcome.kind === "aborted") {
        return makeOutcome(run, "cancelled", { reason: run.abortReason ?? "aborted", errorCode: "AGENT_ABORTED" });
      }
      if (outcome.kind === "restart") {
        // 为已发送的旧请求合并改口后重新推理：计新决策与新发送，旧请求作废。
        continue;
      }
      if (outcome.kind === "failed") {
        const visible = hub.history.some(
          (event) => event.kind === "reply.delta" && event.runId === run.id && event.payload.decisionId === decisionId,
        );
        const measured = state.toolResults.some((result) => result.ok && result.scopeRef === "clip");
        const interrupted = measured ? "已完成片段测量，未生成新方案。" : "";
        emit(
          "message.final",
          run,
          {
            text: visible ? `回复中断 · 未执行${interrupted ? `。${interrupted}` : ""}` : interrupted,
            decisionId,
            failed: true,
            code: outcome.code,
          },
          { messageId: run.messageId },
        );
        return makeOutcome(run, "failed", {
          reason: "request_failed",
          errorCode: outcome.code,
          note: outcome.message,
          toolResults: state.toolResults,
        });
      }
      const response = outcome.response;
      const legacy = response.plan && response.plan.mode !== "tools" ? response.plan.steps : undefined;
      emit(
        "message.final",
        run,
        {
          text: response.reply,
          decisionId,
          toolOnly: !response.reply,
          ...(readOnly ? {} : { goal: response.goal, legacySteps: legacy ?? [] }),
        },
        { messageId: run.messageId },
      );
      if (!response.plan || response.plan.steps.length === 0) {
        const presented = hub.history.some((event) => event.kind === "candidate.ready" && event.runId === run.id);
        if (
          !readOnly &&
          !claimNudgeUsed &&
          claimsUnrenderedPreview(response.reply, presented) &&
          remaining().decisions > 0 &&
          remaining().sends > 0
        ) {
          claimNudgeUsed = true;
          conversation.push(user, { role: "assistant", content: sanitizeText(outcome.content).slice(0, 12000) });
          const correction =
            "【宿主核对】正文称已生成试听卡，但本轮无 render_preview(present=true) 成功回执。要交付试听请单独调用 render_preview(present=true)，否则明确说明尚未生成卡片。";
          state = { ...state, previousReply: response.reply, additions: [...state.additions, correction] };
          continue;
        }
        if (awaiting) return waitFor(run, { reason: "reply", response, toolResults: state.toolResults });
        return makeOutcome(run, "completed", { response, toolResults: state.toolResults });
      }
      if (readOnly) {
        return makeOutcome(run, "failed", {
          reason: "read_only_plan",
          errorCode: "READ_ONLY",
          note: "只读请求不允许调用工具，整批零执行。",
        });
      }
      let steps: readonly AgentProtocolStep[] = response.plan.steps;
      if (response.plan.mode !== "tools") {
        const converted = convertLegacySteps(response.plan.mode, response.plan.steps);
        if ("reason" in converted)
          return makeOutcome(run, "completed", { response, toolResults: state.toolResults, note: converted.reason });
        steps = converted.steps;
      }
      // 历史轮保留事实与角色配对，仅在最新请求重复完整工具协议。
      conversation.push(
        { ...user, content: user.content.split("\n\n", 1)[0]! },
        { role: "assistant", content: sanitizeText(outcome.content).slice(0, 12000) },
      );
      const previousState = state;
      state = { ...state, previousReply: response.reply };
      const batch = await handleBatch(run, steps, decisionId, state, readOnly, runBudget, legacy);
      if (batch.kind === "restart") {
        conversation.splice(-2);
        state = previousState;
        continue;
      }
      if (batch.kind === "end") return batch.outcome;
      if (legacy && batch.state.toolResults.every((result) => result.ok))
        return makeOutcome(run, "completed", { response, toolResults: batch.state.toolResults });
      state = batch.state;
    }
  }
  const finalize = (run: ActiveRun, outcome: RunOutcome): RunOutcome => {
    if (active === run) active = null;
    run.settleDone();
    if (outcome.terminal === "completed" && !awaiting && !queuePaused && queue.length > 0 && !active) {
      const next = queue.shift();
      if (next !== undefined) {
        if (deps.submitQueued) void deps.submitQueued(next);
        else void runNew(next, { queued: true });
      }
    }
    return outcome;
  };
  async function runNew(text: string, options: SubmitOptions): Promise<RunOutcome> {
    const trimmed = text.trim();
    runSeq += 1;
    const id = runSeq;
    const run = createActiveRun(id, `${sessionId}-m${id}`);
    active = run;
    awaiting = false;
    if (!options.queued) {
      flow.additionsSinceBatch += 1;
    }
    runBudget = emptyCounters();
    emit("run.start", run, {
      local: Boolean(options.local),
      readOnly: Boolean(options.readOnly),
      queued: Boolean(options.queued),
      text: trimmed,
    });
    let outcome: RunOutcome;
    try {
      outcome = await executeRun(run, trimmed, options);
    } catch {
      outcome = makeOutcome(run, "failed", { reason: "internal", errorCode: "AGENT_TOOL_FAILED" });
    }
    if (run.expired && outcome.terminal !== "expired") {
      outcome = { ...outcome, terminal: "expired", reason: "expired", errorCode: "AGENT_EXPIRED" };
    }
    return finalize(run, outcome);
  }
  const submit = async (text: string, options: SubmitOptions = {}): Promise<RunOutcome> => {
    if (text.trim().length === 0) {
      return {
        runId: runSeq,
        messageId: `${sessionId}-m${runSeq}`,
        terminal: "failed",
        reason: "empty_input",
        errorCode: "AGENT_EMPTY_INPUT",
        response: null,
        toolResults: [],
        counters: { ...counters },
      };
    }
    if (active) {
      const running = active;
      steer(text);
      await running.done;
      return {
        runId: running.id,
        messageId: running.messageId,
        terminal: "cancelled",
        reason: "steered",
        errorCode: null,
        response: null,
        toolResults: [],
        counters: { ...counters },
      };
    }
    return runNew(text, options);
  };
  const steer = (text: string): boolean => {
    const trimmed = text.trim();
    if (!active || !trimmed || active.aborted) return false;
    active.pendingAdditions.push(trimmed);
    flow.evidenceSeq += 1;
    flow.additionsSinceBatch += 1;
    active.restartRequested = true;
    for (const controller of active.toolControllers) controller.abort();
    active.attemptAbort?.abort();
    emit(
      "phase",
      active,
      { stage: "understanding", label: "已补充本轮要求，正在合并", attempt: 0 },
      { messageId: active.messageId },
    );
    return true;
  };
  const followUp = (text: string): boolean => {
    const trimmed = text.trim();
    if (!active || active.aborted || !trimmed || queue.length >= 3) return false;
    if (!queue.length) queuePaused = false;
    queue.push(trimmed);
    return true;
  };
  const removeQueued = (index: number): boolean => {
    if (index < 0 || index >= queue.length) return false;
    queue.splice(index, 1);
    return true;
  };
  const abort = (reason = "aborted"): void => {
    queuePaused = true;
    if (!active) return;
    active.aborted = true;
    active.abortReason = reason;
    active.controller.abort();
    active.attemptAbort?.abort();
    for (const controller of active.toolControllers) controller.abort();
  };
  const invalidate = (reason = "expired"): void => {
    queuePaused = true;
    awaiting = false;
    queue.length = 0;
    cache = new Map();
    inflight.clear();
    flow.evidenceSeq += 1;
    flow.lastBatch = null;
    flow.repeatCount = 0;
    if (active) {
      active.expired = true;
      active.aborted = true;
      active.abortReason = reason;
      active.controller.abort();
      active.attemptAbort?.abort();
      for (const controller of active.toolControllers) controller.abort();
    }
  };
  return {
    sessionId,
    hub,
    counters,
    get state() {
      return currentState();
    },
    get queue() {
      return queue.slice();
    },
    get awaiting() {
      return awaiting;
    },
    get events() {
      return hub.history;
    },
    subscribe: (listener) => hub.subscribe(listener),
    submit,
    steer,
    followUp,
    removeQueued,
    abort,
    invalidate,
    setAwaiting(value) {
      awaiting = value;
    },
    touchFacts() {
      flow.evidenceSeq += 1;
      flow.repeatCount = 0;
    },
    async waitForIdle() {
      while (active) await active.done;
    },
  };
}
