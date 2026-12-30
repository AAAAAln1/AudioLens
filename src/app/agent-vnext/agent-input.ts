import { AUDIO_SKILLS } from "../../core/agent/skills/registry";
import { describeIntent } from "./studio-intent";
import { type RunOutcome } from "../../core/agent/vnext/dispatch";
import { type StudioDirectionId } from "../../core/agent/vnext/preference-directions";
import {
  minimalPreferenceSummary,
  resolvePreferences,
  strengthToRatio,
} from "../../core/agent/vnext/preference-resolve";
import { AGENT_DEFAULTS as DEFAULTS } from "../../core/llm/limits";
import type { AgentCommit } from "./agent-commit";
import type { AgentMemory } from "./agent-memory";
import type { AgentRuntime } from "./agent-runtime";
import type { AgentSelection } from "./agent-selection";
import type { AgentState } from "./agent-state";
import {
  detectOfflineDirection,
  parseConstraints,
  parseLocalCommand,
  skillToDirection,
  type LocalCommand,
  type OfflinePreviewPlan,
  type TurnConstraints,
} from "./local-rules";
import { detailSuffix, type PreferenceNotice } from "./studio-views";
function parseExplicitTime(
  text: string,
  sampleRate: number,
  totalSamples: number,
): { start: number; end: number } | null | "invalid" {
  const normalized = text.replace(/：/g, ":").replace(/[—–~～]/g, "-");
  const mmss = /(\d{1,2}):(\d{2})\s*[-至到]\s*(\d{1,2}):(\d{2})/.exec(normalized);
  if (mmss) {
    const startSec = Number(mmss[1]) * 60 + Number(mmss[2]);
    const endSec = Number(mmss[3]) * 60 + Number(mmss[4]);
    const start = Math.round(startSec * sampleRate);
    const end = Math.round(endSec * sampleRate);
    if (start < 0 || end > totalSamples || end <= start) return "invalid";
    return { start, end };
  }
  const secondsRange = /(\d+(?:\.\d+)?)\s*(?:秒|s)?\s*[-至到]\s*(\d+(?:\.\d+)?)\s*(?:秒|s)/i.exec(normalized);
  if (secondsRange) {
    const start = Math.round(Number(secondsRange[1]) * sampleRate);
    const end = Math.round(Number(secondsRange[2]) * sampleRate);
    if (start < 0 || end > totalSamples || end <= start) return "invalid";
    return { start, end };
  }
  const single = /第\s*(\d+(?:\.\d+)?)\s*秒|(\d+(?:\.\d+)?)\s*秒(?:处|附近|开始)/.exec(normalized);
  if (single) {
    const seconds = Number(single[1] ?? single[2]);
    const center = Math.round(seconds * sampleRate);
    if (!(center >= 0 && center <= totalSamples) || !(seconds >= 0)) return "invalid";
    const half = Math.round(6 * sampleRate);
    return { start: Math.max(0, center - half), end: Math.min(totalSamples, center + half) };
  }
  return null;
}
export function createAgentInput(
  {
    session,
    goal,
    lastEvaluation,
    busy,
    scope,
    progress,
    error,
    mode,
    runState,
    queue,
    preferenceNotice,
    preferencesDisabled,
    displayPrefs,
    interactionOverride,
    savedPreferences,
    refreshSaved,
    gatewayEnabled,
    pushMessage,
    setAssistantText,
    say,
    getRound,
    activeRound,
    captureTarget,
    updateProgress,
    refreshDisplayPrefs,
    stage,
    deps,
    task,
    mapHintDirectionToDirectionId,
    mergeConstraints,
  }: AgentState,
  { dispatch, runLocalPlan, toolPort }: AgentRuntime,
  { previewMemory, deletePreference, disablePreferencesForTask }: AgentMemory,
  { slotOf, selectCandidateInternal, withdrawSelectionInternal, continueRound, rejectRoundInternal }: AgentSelection,
  { undoCommitted }: AgentCommit,
) {
  function applyPreferencesFor(
    text: string,
    constraints: TurnConstraints,
    explicitSkillId: string | null,
  ): {
    notice: PreferenceNotice | null;
    preferenceBias: { directionId: StudioDirectionId; sign: "more" | "less"; ratio: number } | null;
    detected: StudioDirectionId | null;
  } {
    const explicitSkillDirection = explicitSkillId ? skillToDirection(explicitSkillId) : null;
    const detected = explicitSkillDirection ?? detectOfflineDirection(text);
    if (!detected) {
      preferenceNotice.value = null;
      return { notice: null, preferenceBias: null, detected };
    }
    const directionNames = [detected, ...(detected === "comfort" ? ["high_tone"] : [])];
    const resolved = resolvePreferences(
      {
        mode: "studio",
        purpose: deps.getPurpose?.() ?? null,
        directions: directionNames,
        blockedDirections: constraints.blockedDirections,
        ignoreAll: constraints.ignorePreferences,
        disableForTask: preferencesDisabled.value || constraints.neutralRestart,
      },
      savedPreferences.value,
    );
    const hint =
      resolved.hints.find(
        (entry) => mapHintDirectionToDirectionId(entry.direction) === detected || entry.direction === detected,
      ) ?? null;
    const previous = preferenceNotice.value;
    const approved =
      previous?.approvedForSend === true &&
      previous.hints.length === resolved.hints.length &&
      previous.hints.every(
        (old, index) =>
          old.recordId === resolved.hints[index]?.recordId && old.revision === resolved.hints[index]?.revision,
      );
    const notice: PreferenceNotice = {
      hints: resolved.hints,
      ignored: resolved.ignored,
      summary: minimalPreferenceSummary(resolved.hints),
      disabledForTask: preferencesDisabled.value || constraints.ignorePreferences || constraints.neutralRestart,
      approvedForSend: approved,
      approvedSummary: approved ? previous.approvedSummary : null,
    };
    preferenceNotice.value = notice;
    const bias =
      hint && notice.hints.some((entry) => entry.recordId === hint.recordId) && !notice.disabledForTask
        ? {
            directionId: (mapHintDirectionToDirectionId(hint.direction) ?? detected) as StudioDirectionId,
            sign: hint.sign,
            ratio: strengthToRatio(hint.strength),
          }
        : null;
    return { notice, preferenceBias: bias, detected };
  }

  async function handleLocalCommand(command: LocalCommand, text: string): Promise<boolean> {
    const round = activeRound.value;
    if (command.kind === "select") {
      if (!round) {
        say("现在没有可比对的试听版本，先告诉我想怎么调。");
        return true;
      }
      let candidateId: string | null = null;
      if (command.index !== null) {
        const slot = command.index;
        candidateId = round.orderedIds[slot - 1] ?? null;
        if (!candidateId) {
          say("这一轮只有一版可选。");
          return true;
        }
      } else {
        candidateId =
          task.lastPlayedId && round.orderedIds.includes(task.lastPlayedId)
            ? task.lastPlayedId
            : round.orderedIds.length === 1
              ? round.orderedIds[0]!
              : null;
        if (!candidateId) {
          say("请说是“选 1”还是“选 2”。");
          return true;
        }
      }
      selectCandidateInternal(round.roundId, candidateId);
      const updated = getRound(round.roundId);
      const candidate = updated?.candidates.find((entry) => entry.id === candidateId);
      if (candidate) {
        const detail = detailSuffix(displayPrefs.value.detail, candidate.changeLabel);
        setAssistantText(
          task.activeAssistantTurn,
          `已选第 ${updated?.roundNumber ?? ""} 轮方案 ${candidate.slot} · 仍未改全曲${detail}。可以继续微调、撤回选择，或点击“把方案 ${candidate.slot} 应用到全曲”。`,
        );
      }
      if (command.alsoContinue) await continueRound("explore");
      return true;
    }
    if (command.kind === "withdraw_selection") {
      if (!round) {
        say("当前没有可撤回的选择。");
        return true;
      }
      withdrawSelectionInternal(round.roundId);
      const savedNote = savedPreferences.value.some((record) => record.kind === "taste")
        ? "已另行保存的偏好仍保留。"
        : "";
      setAssistantText(task.activeAssistantTurn, `已撤回这次选择，仍保留本轮试听。${savedNote}`);
      return true;
    }
    if (command.kind === "reject") {
      if (!round) {
        say("当前没有可评价的试听版本。");
        return true;
      }
      await rejectRoundInternal(round.roundId, command.reason);
      return true;
    }
    if (command.kind === "adjust" || command.kind === "continue") {
      if (!round) {
        say("请先让我准备一段可试听的版本，再继续细调。");
        return true;
      }
      const mode = command.kind === "adjust" ? command.mode : "explore";
      const handled = await continueRound(mode);
      if (!handled) {
        if (gatewayEnabled()) return false;
        say("当前没有新的同轴可比点了，可以换个方向或结束。");
      }
      return true;
    }
    if (command.kind === "apply_whole_hint") {
      const index = command.index ?? (round ? slotOf(round, round.selectedId) : null);
      say(
        `应用全曲需要点击卡片上的“把方案 ${index ?? "1"} 应用到全曲”按钮确认；在输入框发送消息不会代替点击，也不会改动任何参数。`,
      );
      return true;
    }
    if (command.kind === "undo_committed") {
      const transaction = [...session.value.transactions].reverse().find((entry) => entry.undoAvailable);
      if (!transaction) {
        say("没有可撤销的全曲修改。");
        return true;
      }
      const result = undoCommitted(transaction.transactionId);
      if (!result.ok) say(result.message);
      return true;
    }
    if (command.kind === "remember") {
      previewMemory(text);
      say("请确认要记住的听感方向、范围与覆盖对象；确认前不会写入任何长期偏好。");
      return true;
    }
    if (command.kind === "delete_preference") {
      const tastes = savedPreferences.value.filter((record) => record.kind === "taste");
      if (tastes.length === 1) {
        const record = tastes[0]!;
        await deletePreference(record.id, record.revision);
      } else {
        say(
          tastes.length === 0 ? "目前没有已保存的长期偏好。" : "已保存多条偏好，请在本机偏好列表中点选要删除的那一条。",
        );
      }
      return true;
    }
    if (command.kind === "disable_preference") {
      disablePreferencesForTask();
      return true;
    }
    return false;
  }

  function currentIntent(consult: boolean, withoutFile = false) {
    const text = task.requestText;
    const constraints = task.activeConstraints;
    const measurement = withoutFile ? null : (deps.getMeasurement?.() ?? null);
    const explicitSkillId = AUDIO_SKILLS.skills.find((skill) => text.includes(skill.name))?.id ?? null;
    if (consult) preferenceNotice.value = null;
    const preferenceBias = consult ? null : applyPreferencesFor(text, constraints, explicitSkillId).preferenceBias;
    const intent = describeIntent({
      text,
      baseParams: deps.getParams(),
      chain: deps.chain,
      measurement,
      constraints,
      explicitSkillId,
      preferenceBias,
      roundSeed: task.turns,
      roundId: `turn-${task.turns}`,
    });
    goal.value = consult ? null : intent.goal;
    return intent;
  }

  function replan(): OfflinePreviewPlan {
    const intent = currentIntent(task.activeConstraints.readOnly);
    if (task.activeConstraints.readOnly)
      return {
        reply: intent.advice || "本轮仅分析，已停止生成试听。",
        steps: [],
        grid: null,
        pointIndices: [],
        notes: [],
        directionId: null,
      };
    return intent.localPlan();
  }

  function handleOutcome(outcome: RunOutcome, assistantIdx: number): void {
    runState.value = dispatch.state;
    queue.value = dispatch.queue;
    if (outcome.terminal === "failed") {
      error.value = outcome.errorCode;
      mode.value = "degraded";
    } else if (outcome.terminal === "cancelled") {
      error.value = outcome.errorCode;
    } else if (outcome.terminal === "waiting" || outcome.terminal === "completed") {
      mode.value = "online";
    }
    if (!task.assistantText && outcome.terminal === "completed" && outcome.response?.reply) {
      setAssistantText(assistantIdx, outcome.response.reply);
    }
  }

  async function submit(text: string, readOnly = false): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (dispatch.state === "settling") {
      const generation = task.generation;
      busy.value = true;
      await dispatch.waitForIdle();
      if (generation !== task.generation) return;
    }
    if (dispatch.state === "running") {
      steer(trimmed);
      return;
    }
    if (task.committing) {
      pushMessage("agent", "正在把所选方案应用到全曲，请等待处理完成后再发送。");
      return;
    }
    const maxTurns = deps.gateway?.maxTurns ?? DEFAULTS.maxTurns;
    if (maxTurns > 0 && task.turns >= maxTurns) {
      error.value = "AGENT_TURN_LIMIT";
      pushMessage("agent", `已达到最大轮次 ${maxTurns}，可在助手参数中提高上限或填 0 继续当前会话。`);
      return;
    }
    task.turns += 1;
    pushMessage("user", trimmed);
    const assistantIdx = pushMessage("agent", "");
    task.activeAssistantTurn = assistantIdx;
    task.assistantText = "";
    error.value = null;
    stage("understanding", "解析请求");
    updateProgress("understanding", gatewayEnabled() ? "正在整理你的要求" : "使用本地规则", 1, true);

    // 本轮约束与显式位置。
    const constraints = parseConstraints(trimmed, deps.getParams());
    task.activeConstraints = constraints;
    const measurement = readOnly ? null : (deps.getMeasurement?.() ?? null);
    const range = measurement && parseExplicitTime(trimmed, measurement.sampleRate, measurement.samplesPerChannel);
    if (range === "invalid") {
      setAssistantText(assistantIdx, "指定位置无效，请重新选择试听片段。");
      updateProgress("awaiting", "请重新选择片段", 1);
      return;
    }
    // 本次临时显示偏好。
    if (/这次.{0,4}(?:看)?(?:技术细节|详细参数)|展开.*参数/.test(trimmed)) interactionOverride.value = "technical";
    else if (/这次.{0,4}(?:简洁|简短|少讲)/.test(trimmed)) interactionOverride.value = "concise";
    else interactionOverride.value = null;
    refreshDisplayPrefs();

    const command = parseLocalCommand(trimmed);
    if (!readOnly && !constraints.readOnly) {
      if (command.kind !== "none") {
        const handled = await handleLocalCommand(command, trimmed);
        if (handled) return;
      }
      if (constraints.ignorePreferences) {
        preferencesDisabled.value = true;
      }
    }

    const generation = task.generation;
    const beforeScope = scope();
    task.requestText = trimmed;
    task.legacySteps = [];
    lastEvaluation.value = null;
    const consult = readOnly || constraints.readOnly;
    if (!consult) refreshSaved();
    const intent = currentIntent(consult, readOnly);
    if (!readOnly && intent.greeting) {
      setAssistantText(assistantIdx, intent.greeting);
      progress.value = null;
      return;
    }
    if (measurement && captureTarget(range ?? undefined)) {
      toolPort.reset();
      dispatch.touchFacts();
    }
    if (!gatewayEnabled()) {
      mode.value = "offline";
      if (consult || /诊断/.test(trimmed)) {
        setAssistantText(
          assistantIdx,
          readOnly
            ? "当前处于离线模式，请先导入音频或配置在线模型后再咨询。未执行任何操作。"
            : intent.advice || "本轮仅分析，未修改参数。请先载入音频。",
        );
        progress.value = null;
        return;
      }
      const plan = intent.localPlan();
      await runLocalPlan(trimmed, plan);
      runState.value = dispatch.state;
      return;
    }
    mode.value = "configured";
    const options = { readOnly: consult, hasAudio: Boolean(measurement) };
    const outcome = await dispatch.submit(trimmed, options);
    if (generation !== task.generation || assistantIdx !== task.activeAssistantTurn) return;
    if (beforeScope !== scope()) {
      setAssistantText(assistantIdx, "音频或参数已更换，请重新提出请求。");
      return;
    }
    handleOutcome(outcome, assistantIdx);
    if (consult && measurement && outcome.terminal === "completed")
      updateProgress("readonly", "本轮仅分析，未修改参数。");
    if (outcome.note === "legacy_suggest") setAssistantText(assistantIdx, `${task.assistantText} 本轮未修改任何参数。`);
    if (
      !consult &&
      !task.activeConstraints.readOnly &&
      outcome.terminal === "failed" &&
      outcome.errorCode === "LLM_UNAVAILABLE" &&
      !outcome.toolResults.some((result) => result.ok) &&
      !task.assistantText.includes("回复中断") &&
      !outcome.note?.includes("413")
    ) {
      const plan = replan();
      if (plan.steps.length) {
        await runLocalPlan(task.requestText, plan, "模型暂时不可用，以下为本地备选。已降级为离线试听。");
        runState.value = dispatch.state;
      }
    }
  }

  const steer = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const ok = dispatch.steer(trimmed);
    if (ok) {
      pushMessage("user", trimmed);
      task.requestText += `\n${trimmed}`;
      task.activeConstraints = mergeConstraints(task.activeConstraints, parseConstraints(trimmed, deps.getParams()));
      if (task.activeConstraints.readOnly || task.activeConstraints.ignorePreferences) preferenceNotice.value = null;
      if (goal.value) currentIntent(task.activeConstraints.readOnly);
      const m = deps.getMeasurement?.();
      const range = m && parseExplicitTime(trimmed, m.sampleRate, m.samplesPerChannel);
      if (range === "invalid") {
        dispatch.abort("invalid_range");
        setAssistantText(task.activeAssistantTurn, "指定位置无效，已停止本轮，请重新选择试听片段。");
      } else if (m && captureTarget(range ?? undefined)) {
        toolPort.reset();
        dispatch.touchFacts();
      }
    }
    return ok;
  };

  const followUp = (text: string): boolean => {
    const ok = dispatch.followUp(text);
    queue.value = dispatch.queue;
    return ok;
  };

  const removeQueued = (index: number): void => {
    dispatch.removeQueued(index);
    queue.value = dispatch.queue;
  };

  return { submit, steer, followUp, removeQueued, replan };
}
export type AgentInput = ReturnType<typeof createAgentInput>;
