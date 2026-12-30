import { createDialogue, providerIssue } from "../agent-context";
import { addToolTrace } from "../../core/agent/session";
import { protocolGoalToSpec, type AgentProtocolGoal } from "../../core/agent/protocol";
import { isApprovalActive } from "../agent-approval";
import { metricSummary } from "../../core/agent/vnext/candidates";
import type { ModelTransport } from "../../core/agent/vnext/dispatch";
import { createDispatchSession, type DispatchSession, type RunOutcome } from "../../core/agent/vnext/dispatch";
import type { RunEvent } from "../../core/agent/vnext/events";
import { availableParamKeys } from "../../core/agent/vnext/param-merge";
import type { ToolCallResult } from "../../core/agent/vnext/types";
import { AGENT_DEFAULTS, validBudget } from "../../core/llm/limits";
import type { AgentRounds } from "./agent-rounds";
import type { AgentState } from "./agent-state";
import { type OfflinePreviewPlan } from "./local-rules";
import { createStudioToolPort } from "./studio-tools";
import { previewProgress, toolLabel } from "./studio-views";
import { createModelTransport } from "./transport";

export function createAgentRuntime(
  {
    session,
    busy,
    progress,
    error,
    goal,
    toolCards,
    runState,
    queue,
    rounds,
    preferenceNotice,
    now,
    sourceVersion,
    scope,
    pushMessage,
    setAssistantText,
    updateRound,
    getRound,
    activeRound,
    targetSnapshot,
    updateProgress,
    addCard,
    stage,
    deps,
    task,
    approvals,
    mapHintDirectionToDirectionId,
  }: AgentState,
  { handleRound, createHostApproval }: AgentRounds,
  submitQueued: (text: string) => Promise<void>,
  replan: () => OfflinePreviewPlan,
) {
  const toolPort = createStudioToolPort({
    preview: deps.studioPreview ?? null,
    getMeasurement: () => deps.getMeasurement?.() ?? null,
    getDiagnosis: () => deps.getDiagnosis?.() ?? null,
    getChain: () => deps.chain,
    getSourceVersion: () => sourceVersion(),
    getBaseParams: () => deps.getParams(),
    getLocks: () => task.activeConstraints.locks,
    getGoal: () => goal.value,
    hasSelection: () => targetSnapshot()?.source === "workbench_selection",
    getLoudnessMode: () =>
      goal.value?.type === "loudness" || goal.value?.skillId === "program-delivery" ? "actual" : "equal",
    prepareClip: async (base, signal) => {
      const preview = deps.studioPreview;
      if (!preview) throw Object.assign(new Error("尚未接入试听服务"), { code: "CLIP_SOURCE_MISSING" });
      return preview.prepareClip({
        base,
        ...(deps.getSelection ? { selection: task.waveform } : {}),
        ...(task.activeClipExplicit ? { explicit: task.activeClipExplicit } : {}),
        ...(signal ? { signal } : {}),
      });
    },
    setGoal: (next) => {
      goal.value = next;
    },
    onRound: (info) => {
      if (
        !/LUFS|dBTP/i.test(task.assistantText) &&
        /测|分析|查看/.test(task.requestText) &&
        /响度|峰值|LUFS|dBTP/i.test(task.requestText)
      ) {
        const m = info.clip.measurement;
        setAssistantText(
          task.activeAssistantTurn,
          `原声片段综合响度 ${m.lufs.toFixed(2)} LUFS，真峰值 ${m.truePeakDbtp.toFixed(2)} dBTP。${task.assistantText}`,
        );
      }
      handleRound({
        ...info,
        goal: goal.value,
        candidates: info.candidates.map(({ summary }) => ({ summary, pcm: null })),
      });
      const only = info.candidates.filter((c) => c.summary.status === "ready");
      if (only.length === 1)
        session.value = {
          ...session.value,
          plan: {
            goal: "repair",
            version: 1,
            maxTurns: deps.gateway?.maxTurns ?? AGENT_DEFAULTS.maxTurns,
            maxToolCalls: deps.gateway?.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
            steps: [
              {
                stepId: only[0]!.summary.id,
                tool: "render_preview",
                args: { params: only[0]!.summary.patch },
                reason: "片段试听",
                requiresApproval: false,
              },
            ],
          },
        };
    },
    getTransactions: () => session.value.transactions,
    requestApproval: (input) => createHostApproval(input),
    canExport: () => {
      try {
        return deps.canExport?.() ?? Boolean(deps.getResultFingerprint());
      } catch {
        return false;
      }
    },
  });

  const transport: ModelTransport = createModelTransport({
    getGateway: () => deps.gateway,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.onTelemetry ? { onTelemetry: deps.onTelemetry } : {}),
    now,
  });

  const buildSnapshot = () => {
    const measurement = deps.getMeasurement?.() ?? null;
    const diagnosis = deps.getDiagnosis?.() ?? null;
    const params = deps.getParams();
    const activeParams: Record<string, unknown> = {};
    const priority = new Set<string>(Object.keys(task.activeConstraints.locks.keys));
    const current = activeRound.value;
    if (current) {
      const selected = current.candidates.find((candidate) => candidate.id === current.selectedId);
      for (const change of selected?.summary.effectiveChanges ?? []) priority.add(change.key);
    }
    for (const key of Object.keys(params)) {
      if (priority.has(key) || params[key]?.source !== "default") activeParams[key] = params[key]?.value;
    }
    const clip = toolPort.getActiveClip();
    const notice = preferenceNotice.value;
    return {
      mode: "studio",
      scope: "studio.clip",
      appliedToWhole: rounds.value.some((round) => round.appliedToWhole),
      hasAudio: Boolean(measurement),
      input: measurement ? "已导入音频" : "无音频",
      selectedChanges:
        current?.candidates.find((candidate) => candidate.id === current.selectedId)?.summary.effectiveChanges ?? [],
      latestCommit: session.value.transactions.filter((tx) => tx.undoAvailable).at(-1)?.evaluation?.after ?? null,
      target: targetSnapshot(),
      clip: clip
        ? {
            range: [clip.clip.start, clip.clip.end],
            sampleRate: clip.clip.sampleRate,
            seconds: (clip.clip.end - clip.clip.start) / clip.clip.sampleRate,
            comparisonReady: clip.comparison,
            notes: clip.notes,
          }
        : null,
      shown:
        current && clip?.clip.clipId === current.clipId
          ? Object.fromEntries(current.orderedIds.map((id, index) => [String(index + 1), id]))
          : {},
      presented: rounds.value.slice(-3).map((round) => ({
        round: round.roundNumber,
        range: round.rangeLabel,
        active: round.active,
        stale: round.stale,
        selectedId: round.selectedId,
        candidates: round.orderedIds.flatMap((id) => {
          const candidate = round.candidates.find((entry) => entry.id === id);
          return candidate ? [{ id: candidate.id, status: candidate.status, patch: candidate.summary.patch }] : [];
        }),
      })),
      recentTurns: task.recentTurns.slice(-4),
      selected: current?.selectedId ?? null,
      protected: task.activeConstraints.locks.descriptions.length
        ? task.activeConstraints.locks.descriptions
        : Object.keys(task.activeConstraints.locks.keys).map((key) => `${key} 保持不变`),
      activeParams,
      availableParamKeys: task.activeConstraints.readOnly ? undefined : availableParamKeys(deps.chain),
      metrics: measurement ? metricSummary(measurement) : null,
      diagnosis: diagnosis
        ? { summaryCode: diagnosis.summaryCode, codes: diagnosis.findings.map((finding) => finding.code) }
        : null,
      preferences:
        notice?.approvedForSend && notice.approvedSummary ? { approvedSummary: notice.approvedSummary } : undefined,
    };
  };

  const dialogue = createDialogue();
  // 对话身份绑定稳定音源会话和模型，不把只读模式或参数修订号变化当成换人。
  const identity = () =>
    JSON.stringify([
      deps.getConversationScope?.() ?? "",
      deps.getModelScope?.(),
      deps.gateway?.model,
      deps.gateway?.reasoningEffort,
    ]);
  let owner = "";
  let request = "";
  const dispatch: DispatchSession = createDispatchSession({
    scope: "studio",
    submitQueued,
    replanLocal: () => prepareLocal(replan()),
    isReadOnly: () => task.activeConstraints.readOnly,
    tools: toolPort.port,
    transport: {
      get configured() {
        return transport.configured;
      },
      async send(messages, options) {
        const version = scope();
        const generation = task.generation;
        const valid = () => version === scope() && generation === task.generation && !options.signal.aborted;
        const result = await transport.send(messages, {
          ...options,
          onDelta: (text) => {
            if (valid()) options.onDelta(text);
          },
        });
        return valid() ? result : { kind: "aborted" };
      },
    },
    context: {
      system: () =>
        "你是 AudioLens 音频工作室的调音助手。用户不必懂参数：你可以先用只读工具取证，再在片段上用 render_preview 准备可试听的一到两版。不能替用户选择、应用到全曲、导出或保存偏好；这些只由界面按钮触发。",
      snapshot: () => buildSnapshot(),
      history() {
        owner = identity();
        return dialogue.history(owner);
      },
    },
    budget: {
      timeoutMs: deps.gateway?.timeoutMs ?? AGENT_DEFAULTS.timeoutMs,
      maxRetries: validBudget("maxRetries", deps.gateway?.maxRetries ?? -1)
        ? deps.gateway!.maxRetries
        : AGENT_DEFAULTS.maxRetries,
      maxTurns: deps.gateway?.maxTurns ?? AGENT_DEFAULTS.maxTurns,
      maxToolCalls: deps.gateway?.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
      maxIterations: deps.gateway?.maxIterations ?? AGENT_DEFAULTS.maxIterations,
    },
    retryDelayMs: deps.retryDelayMs ?? 200,
    sessionId: `agent-${Date.now().toString(36)}`,
  });

  dispatch.subscribe((event) => onEvent(event));

  function onEvent(event: RunEvent): void {
    if (task.clearing && event.kind !== "run.end") return;
    runState.value = dispatch.state;
    if (event.kind === "run.start") {
      task.runSeq += 1;
      owner = "";
      request = String(event.payload.text ?? "");
      for (const item of approvals.value)
        if (!isApprovalActive(item, Date.now())) {
          task.approvalScopes.delete(item.token);
          toolCards.value = toolCards.value.filter((card) => card.id !== item.token);
        }
      if (!activeRound.value && !approvals.value.some((item) => isApprovalActive(item, Date.now())))
        dispatch.setAwaiting(false);
      busy.value = true;
      if (task.activeAssistantTurn === null) task.activeAssistantTurn = pushMessage("agent", "");
      stage("understanding", event.payload["local"] ? "使用本地规则" : "正在整理你的要求");
      updateProgress(
        "understanding",
        event.payload["local"] ? "使用本地规则" : "正在整理你的要求",
        1,
        event.payload.queued === true,
      );
      return;
    }
    if (event.kind === "phase") {
      const stageName = String(event.payload["stage"] ?? "request");
      const label = String(event.payload["label"] ?? "");
      const attempt = typeof event.payload["attempt"] === "number" ? event.payload["attempt"] : 1;
      updateProgress(stageName, label, attempt);
      return;
    }
    if (event.kind === "reply.delta") {
      const text = String(event.payload["text"] ?? "");
      task.assistantText += text;
      setAssistantText(task.activeAssistantTurn, task.assistantText);
      updateProgress("answering", "正在回答");
      return;
    }
    if (event.kind === "reply.reset") {
      task.assistantText = "";
      setAssistantText(task.activeAssistantTurn, "");
      return;
    }
    if (event.kind === "message.final") {
      if (event.payload.goal && goal.value && !goal.value.skillId)
        goal.value = protocolGoalToSpec(event.payload.goal as AgentProtocolGoal, task.requestText);
      if (Array.isArray(event.payload.legacySteps)) task.legacySteps = event.payload.legacySteps;
      if (event.payload.decisionId && !event.payload.failed && goal.value && !task.activeConstraints.readOnly)
        addCard("llm_request", "ok", "模型请求", "收到有效回复");
      const text = String(event.payload["text"] ?? "");
      if (text) {
        task.assistantText = text;
        setAssistantText(task.activeAssistantTurn, text);
      } else if (event.payload["toolOnly"] === true && task.assistantText === "") {
        task.assistantText = "";
        setAssistantText(task.activeAssistantTurn, "");
      }
      return;
    }
    if (event.kind === "tool.start") {
      const callId = String(event.payload["callId"] ?? "");
      const tool = String(event.payload["tool"] ?? "");
      addCard(tool, "pending", toolLabel(tool), "正在执行", null, callId);
      return;
    }
    if (event.kind === "tool.progress") {
      const callId = String(event.payload["callId"] ?? "");
      const card = toolCards.value.find((entry) => entry.id === callId);
      const label =
        card?.tool === "render_preview" ? previewProgress(event.payload) : String(event.payload.label ?? "处理中");
      if (card?.tool === "render_preview") updateProgress("preview", label);
      if (card) addCard(card.tool, "pending", card.argsSummary, label, null, callId);
      return;
    }
    if (event.kind === "tool.end") {
      const callId = String(event.payload["callId"] ?? "");
      const tool = String(event.payload["tool"] ?? "");
      const ok = event.payload["ok"] === true;
      const cached = event.payload["cached"] === true;
      const code = typeof event.payload["code"] === "string" ? event.payload["code"] : null;
      const durationMs = typeof event.payload["durationMs"] === "number" ? event.payload["durationMs"] : 0;
      if (ok && (tool === "export_audio" || tool === "rollback_params")) {
        toolCards.value = toolCards.value.filter((card) => card.id !== callId);
        return;
      }
      const measurement =
        tool === "compare_metrics" && task.legacySteps.some((step) => step.tool === "apply_params")
          ? activeRound.value?.candidates.find((c) => c.status === "ready")?.summary.remeasure
          : null;
      const reading = event.payload.measurement as { metrics?: Record<string, unknown> } | undefined;
      const values = Object.entries(reading?.metrics ?? {})
        .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
        .map(([key, value]) => `${key} ${(value as number).toFixed(2)}`)
        .join(" · ");
      const summary = ok
        ? values
          ? `${cached ? "命中缓存 · " : ""}${values}`
          : measurement
            ? `${measurement.dry.lufs.toFixed(2)} → ${measurement.variant.lufs.toFixed(2)} LUFS`
            : cached
              ? "命中缓存"
              : "完成"
        : `失败：${code ?? "未知原因"}`;
      addCard(tool, ok ? "ok" : "failed", toolLabel(tool), `${summary} · ${durationMs}ms`, ok ? null : code, callId);
      session.value = addToolTrace(session.value, {
        tool,
        stepId: callId,
        durationMs,
        argsSummary: toolLabel(tool),
        resultSummary: summary,
        ok,
        errorCode: ok ? null : code,
      });
      return;
    }
    if (event.kind === "candidate.ready") {
      const roundId = typeof event.payload["roundId"] === "string" ? event.payload["roundId"] : null;
      if (roundId && event.messageId) {
        const view = getRound(roundId);
        if (view && view.messageId !== event.messageId) updateRound(roundId, { messageId: event.messageId });
      }
      return;
    }
    if (event.kind === "awaiting.input") {
      busy.value = false;
      const note = typeof event.payload["note"] === "string" ? event.payload["note"] : "";
      updateProgress("awaiting", note || "等你选择", 1);
      runState.value = dispatch.state;
      return;
    }
    if (event.kind === "commit.requested" || event.kind === "commit.receipt") {
      return;
    }
    if (event.kind === "run.end") {
      busy.value = false;
      runState.value = dispatch.state;
      queue.value = dispatch.queue;
      const terminal = String(event.payload["terminal"] ?? "");
      const results = (event.payload.toolResults ?? []) as readonly ToolCallResult[];
      // 中途失败保留在工具轨迹，只有最后一批仍未解决的错误才进入全局告警。
      if (terminal === "waiting" || terminal === "completed") {
        const failure = results.find((result) => !result.ok);
        error.value = failure && !failure.ok ? failure.code : null;
      }
      // 中断的工具没有完成回执，不能让旧卡继续显示为执行中。
      toolCards.value = toolCards.value.filter(
        (card) => card.status !== "pending" || approvals.value.some((item) => item.token === card.id),
      );
      if (terminal === "failed") {
        const code = typeof event.payload["errorCode"] === "string" ? event.payload["errorCode"] : "AGENT_TOOL_FAILED";
        error.value = code;
        const note = typeof event.payload["note"] === "string" ? event.payload["note"] : "";
        if (code === "READ_ONLY" && task.assistantText && deps.studioPreview) {
          task.assistantText = `${task.assistantText}\n\n只读请求不会执行任何调音计划，本轮未改动任何参数。`;
          setAssistantText(task.activeAssistantTurn, task.assistantText);
        }
        if (!task.assistantText) {
          const friendly =
            code === "READ_ONLY"
              ? "只读请求不会执行任何调音计划，本轮未改动任何参数。"
              : code === "LLM_PARSE_FAILED"
                ? "模型回复无法解析，未执行任何工具。"
                : code === "LLM_UNAVAILABLE"
                  ? `${providerIssue(note) || "模型暂时不可用。"}本轮未执行任何操作。`
                  : `本轮未执行：${note || code}`;
          setAssistantText(task.activeAssistantTurn, friendly);
        }
      } else if (terminal === "waiting") {
        const note = String(event.payload.note ?? "");
        if (note && !["audition", "handoff"].includes(String(event.payload.reason))) {
          setAssistantText(task.activeAssistantTurn, note);
        }
        progress.value = {
          stage: "awaiting",
          label: note || "等你选择",
          attempt: 1,
          startedAt: progress.value?.startedAt ?? Date.now(),
        };
      }
      if (terminal === "completed" && owner && task.assistantText && !task.clearing) {
        dialogue.remember(owner, request || task.requestText, task.assistantText);
      }
      // 未提交试听、失败原因写入结构化 recentTurns 事实快照，不伪装成已执行问答写入对话流。
      if (["completed", "waiting", "failed"].includes(terminal) && task.assistantText && !task.clearing) {
        task.recentTurns.push(
          JSON.stringify({
            user: (request || task.requestText).slice(0, 220),
            terminal,
            reason: event.payload.reason ?? event.payload.errorCode ?? null,
            assistant: task.assistantText.slice(0, 300),
            tools: results
              .slice(-6)
              .map((item) => (item.ok ? (item.scopeRef ? `ok@${item.scopeRef}` : "ok") : item.code)),
          }),
        );
        task.recentTurns.splice(0, Math.max(0, task.recentTurns.length - 8));
      }
      if (terminal !== "waiting") progress.value = null;
    }
  }

  function prepareLocal(plan: OfflinePreviewPlan, prefix = "") {
    if (!plan.steps.length) return { reply: plan.reply, steps: [] };
    const notes = plan.notes.length ? `${plan.notes.join("；")}。` : "";
    task.localPending = {
      directionId: plan.directionId,
      grid: plan.grid,
      pointIndices: plan.pointIndices,
      preferenceUsed:
        preferenceNotice.value && !preferenceNotice.value.disabledForTask && plan.directionId
          ? preferenceNotice.value.hints
              .filter((hint) => mapHintDirectionToDirectionId(hint.direction) === plan.directionId)
              .map((hint) => hint.summary)
          : [],
      singleReason: plan.steps[0]?.args.variants.length === 1 ? "当前约束下只生成了一版可行设置" : null,
    };
    return { reply: `${prefix}${notes}${plan.reply}`, steps: plan.steps };
  }

  async function runLocalPlan(text: string, plan: OfflinePreviewPlan, prefix = ""): Promise<RunOutcome | null> {
    if (!plan.steps.length) {
      setAssistantText(task.activeAssistantTurn, plan.reply);
      progress.value = null;
      return null;
    }
    const turn = task.activeAssistantTurn;
    const outcome = await dispatch.submit(text, { local: prepareLocal(plan, prefix) });
    if (turn === task.activeAssistantTurn) task.localPending = null;
    return outcome;
  }

  function roundStateRefresh(): void {
    runState.value = dispatch.state;
    queue.value = dispatch.queue;
  }
  function rememberCommit(tx: import("../../core/agent/types").AgentTransaction, text: string) {
    const key = identity();
    dialogue.history(key);
    dialogue.remember(key, text, "已应用到全曲并复测。", tx);
  }
  return { toolPort, dispatch, runLocalPlan, roundStateRefresh, dialogue, rememberCommit };
}
export type AgentRuntime = ReturnType<typeof createAgentRuntime>;
