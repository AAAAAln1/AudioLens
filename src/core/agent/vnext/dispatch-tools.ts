/**
 * 工具批次执行：共享缓存/在途复用、并发上限与按输入顺序归并回执。
 */
import type { AgentProtocolStep } from "../protocol";
import { getVnextTool } from "./catalog";
import type { ActiveRun, ToolInvokeOutcome, ToolPort } from "./dispatch-types";
import type { EventKind, EventMeta } from "./events";
import type { DispatchCounters, ToolCallResult, ToolErrorResult } from "./types";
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
export interface StepsExecution {
  readonly results: ToolCallResult[];
  readonly newEvidence: boolean;
  readonly aborted: boolean;
  readonly dsp: number;
}
export function createToolRunner(ctx: {
  readonly emit: (
    kind: EventKind,
    run: ActiveRun,
    payload: Readonly<Record<string, unknown>>,
    meta?: EventMeta,
  ) => void;
  readonly tools: ToolPort;
  readonly clock: () => number;
  readonly counters: DispatchCounters;
  readonly portVersion: () => string;
  readonly getCache: () => Map<string, ToolCallResult>;
  readonly getInflight: () => Map<string, Promise<ToolInvokeOutcome>>;
}) {
  const { emit, counters, clock } = ctx;
  const toToolResult = (callId: string, outcome: ToolInvokeOutcome): ToolCallResult => {
    if (outcome.ok) {
      return {
        callId,
        ok: true,
        ...(outcome.scopeRef !== undefined ? { scopeRef: outcome.scopeRef } : {}),
        data: outcome.data,
      };
    }
    return errorResult(callId, outcome);
  };

  async function invokeCached(
    run: ActiveRun,
    step: AgentProtocolStep,
    callId: string,
    decisionId: number,
  ): Promise<{ result: ToolCallResult; cached: boolean; dsp: number }> {
    const key = `${step.tool}|${stableKey(step.args)}|${ctx.portVersion()}`;
    // 审批和呈现必须重新核对身份并生成新的卡片，只有事实或试算可复用。
    const reusable = getVnextTool(step.tool)?.scheduling !== "handoff" && step.args.present !== true;
    const hit = reusable ? ctx.getCache().get(key) : undefined;
    if (hit) return { result: { ...hit, callId } as ToolCallResult, cached: true, dsp: 0 };
    let job = ctx.getInflight().get(key);
    const fresh = !job;
    if (!job) {
      const controller = new AbortController();
      const forward = (): void => controller.abort();
      run.controller.signal.addEventListener("abort", forward, { once: true });
      run.toolControllers.add(controller);
      const onProgress = (info: Readonly<Record<string, unknown>>): void => {
        if (controller.signal.aborted) return;
        emit("tool.progress", run, { ...info, callId }, { messageId: run.messageId, stepId: step.stepId });
      };
      job = ctx.tools
        .invoke(step.tool, step.args, {
          stepId: step.stepId,
          callId,
          decisionId,
          runId: run.id,
          signal: controller.signal,
          onProgress,
        })
        .catch((): ToolInvokeOutcome => ({ ok: false, code: "TOOL_FAILED", retryable: true }))
        .then((outcome) => {
          run.toolControllers.delete(controller);
          run.controller.signal.removeEventListener("abort", forward);
          return outcome;
        });
      ctx.getInflight().set(key, job);
    }
    let outcome: ToolInvokeOutcome;
    try {
      outcome = await job;
    } finally {
      if (ctx.getInflight().get(key) === job) ctx.getInflight().delete(key);
    }
    if (reusable && fresh && !run.aborted && !run.restartRequested && outcome.ok) {
      ctx.getCache().set(key, toToolResult("", outcome));
    }
    return {
      result: toToolResult(callId, outcome),
      cached: !fresh,
      dsp: fresh && outcome.ok ? (outcome.dsp ?? 0) : 0,
    };
  }

  async function executeSteps(
    run: ActiveRun,
    steps: readonly AgentProtocolStep[],
    decisionId: number,
    cachedOnly: boolean,
  ): Promise<StepsExecution> {
    const entries = steps.map((step, index) => ({
      step,
      callId: `${decisionId}-${index + 1}-${step.stepId}`,
    }));
    const started = new Map<string, number>();
    const results = new Map<string, ToolCallResult>();
    let newEvidence = false;
    let aborted = false;
    let dsp = 0;
    run.toolPhase = true;
    for (const [index, entry] of entries.entries()) {
      started.set(entry.callId, clock());
      emit(
        "tool.start",
        run,
        { callId: entry.callId, tool: entry.step.tool, index },
        { messageId: run.messageId, stepId: entry.step.stepId },
      );
    }
    const record = (entry: (typeof entries)[number], result: ToolCallResult, cached: boolean): void => {
      results.set(entry.callId, result);
      emit(
        "tool.end",
        run,
        {
          callId: entry.callId,
          tool: entry.step.tool,
          ok: result.ok,
          cached,
          durationMs: Math.max(0, clock() - (started.get(entry.callId) ?? clock())),
          ...(result.ok ? { scopeRef: result.scopeRef } : { code: result.code }),
          ...(result.ok && entry.step.tool === "measure_audio" ? { measurement: result.data } : {}),
        },
        { messageId: run.messageId, stepId: entry.step.stepId },
      );
    };
    const runOne = async (entry: (typeof entries)[number]): Promise<void> => {
      if (cachedOnly) {
        const key = `${entry.step.tool}|${stableKey(entry.step.args)}|${ctx.portVersion()}`;
        const hit = ctx.getCache().get(key);
        if (!hit) {
          record(entry, errorResult(entry.callId, { code: "NO_NEW_DATA", retryable: true }), true);
          return;
        }
        counters.cacheHits += 1;
        record(entry, { ...hit, callId: entry.callId } as ToolCallResult, true);
        return;
      }
      const { result, cached, dsp: used } = await invokeCached(run, entry.step, entry.callId, decisionId);
      if (run.aborted || run.controller.signal.aborted || run.restartRequested) {
        aborted = true;
        return;
      }
      dsp += used;
      if (cached) counters.cacheHits += 1;
      else {
        counters.executions += 1;
        counters.dsp += used;
        if (result.ok) newEvidence = true;
      }
      record(entry, result, cached);
    };
    const reads = entries.filter((entry) => getVnextTool(entry.step.tool)?.scheduling !== "preview");
    const previews = entries.filter((entry) => getVnextTool(entry.step.tool)?.scheduling === "preview");
    // 独立只读最多同时 2 个。
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (run.aborted || run.controller.signal.aborted) {
          aborted = true;
          return;
        }
        if (run.restartRequested && !run.attemptAbort) {
          // 补充本轮：取消未提交的渲染，已完成的无副作用读取仍可复用。
          aborted = true;
          return;
        }
        const entry = reads[cursor];
        cursor += 1;
        if (!entry) return;
        await runOne(entry);
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, Math.max(1, reads.length)) }, () => worker()));
    for (const entry of previews) {
      if (aborted || run.aborted || run.controller.signal.aborted) {
        aborted = true;
        break;
      }
      if (run.restartRequested) {
        aborted = true;
        break;
      }
      emit(
        "phase",
        run,
        { stage: "preview", label: "正在准备试听", stepId: entry.step.stepId, decisionId },
        { messageId: run.messageId },
      );
      await runOne(entry);
    }
    run.toolPhase = false;
    const ordered = entries.map(
      (entry) =>
        results.get(entry.callId) ??
        errorResult(entry.callId, { code: aborted ? "TOOL_ABORTED" : "TOOL_FAILED", retryable: true }),
    );
    return { results: ordered, newEvidence, aborted, dsp };
  }

  return { executeSteps };
}
