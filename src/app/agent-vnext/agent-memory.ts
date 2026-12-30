import {
  describePreferenceScope,
  summarizeTaste,
  type InteractionPreferenceRecord,
  type PreferenceRecord,
} from "../../core/agent/vnext/preference-records";
import { minimalPreferenceSummary } from "../../core/agent/vnext/preference-resolve";
import { distributionFromVotes } from "../../core/agent/vnext/preferences";
import type { MemoryConfirmResult } from "../agent-types";
import type { AgentRounds } from "./agent-rounds";
import type { AgentState } from "./agent-state";
import { inferMemoryDraft, type MemoryCardView, type MemoryDraft } from "./studio-views";

export function createAgentMemory(
  {
    memoryCard,
    lastSavedPreference,
    preferenceNotice,
    preferencesDisabled,
    store,
    roundMeta,
    say,
    activeRound,
    refreshSaved,
    directionRuntimes,
    scope,
    task,
    deps,
  }: AgentState,
  { preferenceRuntimeFor }: AgentRounds,
  invalidateDependentRequest: () => void,
) {
  const context = () =>
    JSON.stringify([
      scope(),
      task.turns,
      activeRound.value?.roundId,
      activeRound.value?.selectedId,
      activeRound.value?.voteId,
      deps.getDeviceKey?.(),
      deps.getPurpose?.(),
    ]);
  let draftContext = "";
  let draftRevision = 0;
  let saving = false;
  let undoRevision = 0;

  function invalidatePreference(id?: string) {
    const notice = preferenceNotice.value;
    if (!id) directionRuntimes.clear();
    if (!notice || (id && !notice.hints.some((hint) => hint.recordId === id))) return;
    for (const hint of notice.hints) if (!id || hint.recordId === id) directionRuntimes.delete(hint.direction);
    if (notice.hints.length) invalidateDependentRequest();
    const hints = id ? notice.hints.filter((hint) => hint.recordId !== id) : [];
    preferenceNotice.value = {
      ...notice,
      hints,
      summary: minimalPreferenceSummary(hints),
      approvedSummary: null,
      approvedForSend: false,
    };
  }

  function memoryCardFor(draft: MemoryDraft, conflictNote: string | null = null): MemoryCardView {
    const input = memoryInputFor(draft, 0, null);
    const preview = store.preview(input);
    draftRevision = preview.ok ? preview.preview.storeRevision : 0;
    if (!preview.ok) {
      return {
        draft,
        summary: summarizeTaste({ dimension: draft.dimension, direction: draft.direction, strength: draft.strength }),
        scopeText: scopeTextFor(draft),
        sourceText: "来自本轮试听与明确确认；仅本机使用",
        localOnly: true,
        existingSummary: null,
        existingRevision: null,
        conflictNote: preview.message,
        canConfirm: false,
        confirmDisabledReason: preview.message,
      };
    }
    const existing = preview.preview.existing;
    const existingSummary =
      existing && existing.kind === "taste" ? summarizeTaste(existing) : existing ? `已保存的${existing.option}` : null;
    const disabledReason =
      (draft.scope === "device" || draft.scope === "device-purpose") && !draft.deviceKey
        ? "当前没有稳定设备标识，不能保存为设备范围。"
        : (draft.scope === "purpose" || draft.scope === "device-purpose") && !draft.purpose
          ? "请先选择或提供适用用途。"
          : null;
    return {
      draft,
      summary: preview.preview.next.summary,
      scopeText: scopeTextFor(draft),
      sourceText:
        draft.scope === "common" && draft.mode === "studio"
          ? "本机通用：Studio 和 Live 以后都会参考"
          : "仅在本机保存，不会外发",
      localOnly: true,
      existingSummary,
      existingRevision: existing?.revision ?? null,
      conflictNote: conflictNote ?? (existing ? `将替换已有偏好：${existingSummary} → ${summarizeTaste(draft)}` : null),
      canConfirm: disabledReason === null,
      confirmDisabledReason: disabledReason,
    };
  }

  function scopeTextFor(draft: MemoryDraft): string {
    if (draft.scope === "common") return "本机通用（Studio 和 Live 以后都会参考）";
    if (draft.scope === "device") return "仅当前设备";
    if (draft.scope === "device-purpose") return "仅当前设备与用途";
    return draft.purpose ? `仅当前模式与用途（${draft.purpose}）` : "仅当前模式与用途";
  }

  function memoryInputFor(
    draft: MemoryDraft,
    comparisons: number,
    distribution: import("../../core/agent/vnext/preference-records").PreferenceDistribution | null,
  ) {
    return {
      kind: "taste" as const,
      scope: draft.scope,
      mode: draft.mode,
      purpose: draft.scope === "common" ? null : draft.purpose,
      deviceKey: draft.scope === "device" || draft.scope === "device-purpose" ? draft.deviceKey : null,
      dimension: draft.dimension,
      direction: draft.direction,
      strength: draft.strength,
      comparisons,
      distribution,
      source: comparisons > 0 ? ("user_confirmed" as const) : ("explicit_statement" as const),
    };
  }

  function preferenceEvidenceForDraft(draft: MemoryDraft): {
    comparisons: number;
    distribution: import("../../core/agent/vnext/preference-records").PreferenceDistribution | null;
  } {
    const round = activeRound.value;
    const meta = round ? roundMeta.get(round.roundId) : null;
    if (!round || !meta || !meta.grid || meta.directionId !== draft.dimension)
      return { comparisons: 0, distribution: null };
    const runtime = preferenceRuntimeFor(meta.grid);
    const votes = runtime.state.votes;
    if (votes.length === 0) return { comparisons: 0, distribution: null };
    return { comparisons: votes.length, distribution: distributionFromVotes(meta.grid, votes) };
  }

  function previewMemory(text = ""): void {
    draftContext = context();
    const round = activeRound.value;
    const inference = inferMemoryDraft(text, round?.directionId ?? null);
    const purpose = deps.getPurpose?.() ?? null;
    const draft: MemoryDraft = {
      scope: purpose ? "purpose" : "common",
      mode: "studio",
      purpose,
      deviceKey: deps.getDeviceKey?.() ?? null,
      dimension: inference.dimension,
      direction: inference.direction,
      strength: inference.strength,
    };
    memoryCard.value = memoryCardFor(draft);
  }

  function setMemoryDraft(patch: Partial<MemoryDraft>): void {
    const current = memoryCard.value;
    if (!current) return;
    let next: MemoryDraft = { ...current.draft, ...patch };
    if (next.scope === "common") next = { ...next, purpose: null, deviceKey: null };
    memoryCard.value = memoryCardFor(next);
  }

  async function confirmMemory(): Promise<MemoryConfirmResult> {
    const card = memoryCard.value;
    if (!card) return { ok: false, message: "没有待确认的偏好保存。" };
    if (saving || !card.canConfirm) return { ok: false, message: card.confirmDisabledReason ?? "正在保存偏好。" };
    const valid = () => memoryCard.value === card && draftContext === context();
    if (!valid()) {
      memoryCard.value = null;
      return { ok: false, message: "试听选择、设备或用途已变化，请重新预览偏好。" };
    }
    const draft = card.draft;
    const evidence = preferenceEvidenceForDraft(draft);
    const input = memoryInputFor(draft, evidence.comparisons, evidence.distribution);
    const preview = store.preview(input);
    if (!preview.ok) {
      memoryCard.value = memoryCardFor(draft, preview.message);
      return { ok: false, message: preview.message };
    }
    if ((preview.preview.existing?.revision ?? null) !== card.existingRevision) {
      memoryCard.value = memoryCardFor(draft, "记录已在其它标签页变化，请核对最新值后再确认。");
      return { ok: false, message: "该偏好记录已变化，请核对后重试。" };
    }
    saving = true;
    const saved = await store
      .save(input, {
        valid,
        expectedStoreRevision: draftRevision,
        ...(preview.preview.existing
          ? { expectedId: preview.preview.existing.id, expectedExistingRevision: preview.preview.existing.revision }
          : {}),
      })
      .finally(() => {
        saving = false;
      });
    if (!valid()) return { ok: false, message: "本次保存确认已失效。" };
    if (!saved.ok) {
      const message =
        saved.code === "STORAGE_FAILED" ? "本机保存失败：偏好仅本次可用，请检查存储权限后重试。" : saved.message;
      memoryCard.value = memoryCardFor(draft, message);
      return { ok: false, message };
    }
    const record = saved.record;
    if (record.kind === "taste") {
      lastSavedPreference.value = { recordId: record.id, summary: summarizeTaste(record) };
      const previous = saved.replaced;
      previousUndo.clear();
      previousUndo.set(record.id, previous ?? null);
      undoRevision = record.revision;
      if (previous) invalidatePreference(previous.id);
    }
    memoryCard.value = null;
    refreshSaved();
    const text = record.kind === "taste" ? summarizeTaste(record) : `${record.option}=${record.value}`;
    say(`已保存本机偏好：${text}。${describePreferenceScope(record)}；仅本机使用，可“撤销这次保存”。`);
    return { ok: true, message: "已保存", savedId: record.id };
  }

  const previousUndo = new Map<string, PreferenceRecord | null>();

  function cancelMemory(): void {
    if (!memoryCard.value) return;
    memoryCard.value = null;
    say("已取消保存偏好，未写入任何记录。");
  }

  async function undoLastSavedPreference(): Promise<void> {
    const last = lastSavedPreference.value;
    if (!last) {
      say("没有可撤销的偏好保存。");
      return;
    }
    const saved = store.get(last.recordId);
    if (!saved) {
      lastSavedPreference.value = null;
      say("这条偏好记录已不存在。");
      return;
    }
    if (saved.revision !== undoRevision || !previousUndo.has(last.recordId)) {
      say("偏好已在其他窗口修改，不能撤销较新的保存。");
      refreshSaved();
      return;
    }
    const previous = previousUndo.get(last.recordId) ?? null;
    if (previous && previous.kind === "taste") {
      const input = {
        kind: "taste" as const,
        scope: previous.scope,
        mode: previous.mode,
        purpose: previous.purpose,
        deviceKey: previous.deviceKey,
        dimension: previous.dimension,
        direction: previous.direction,
        strength: previous.strength,
        comparisons: previous.comparisons,
        distribution: previous.distribution,
        source: previous.source,
      };
      const result = await store.save(input, {
        expectedExistingRevision: saved.revision,
        expectedStoreRevision: store.revision(),
      });
      if (!result.ok) {
        say(`撤销保存失败：${result.message}`);
        return;
      }
      say("已撤销这次保存，恢复上一条偏好。");
    } else {
      const result = await store.remove(saved.id, {
        expectedRevision: saved.revision,
        expectedStoreRevision: store.revision(),
      });
      if (!result.ok) {
        say(`撤销保存失败：${result.message}`);
        return;
      }
      say("已撤销这次保存，移除了新添加的偏好记录。");
    }
    invalidatePreference(last.recordId);
    previousUndo.delete(last.recordId);
    lastSavedPreference.value = null;
    refreshSaved();
  }

  async function deletePreference(id: string, expectedRevision?: number): Promise<boolean> {
    const record = store.get(id);
    if (!record) {
      say("记录不存在或已删除。");
      return false;
    }
    const result = await store.remove(id, {
      expectedRevision: expectedRevision ?? record.revision,
      expectedStoreRevision: store.revision(),
    });
    if (!result.ok) {
      say(`删除失败：${result.message}`);
      return false;
    }
    refreshSaved();
    if (lastSavedPreference.value?.recordId === id) lastSavedPreference.value = null;
    // 只让依赖该记录的待生成建议失效；已试听版本保留回听。
    invalidatePreference(id);
    previousUndo.delete(id);
    const fallback = preferenceNotice.value?.hints[0]?.summary;
    say(
      `已删除偏好：${record.kind === "taste" ? summarizeTaste(record) : record.option}。${fallback ? `后续将改参考：${fallback}。` : "后续建议回到中性起点。"}`,
    );
    return true;
  }

  async function clearPreferences(): Promise<boolean> {
    const result = await store.clear({ expectedStoreRevision: store.revision() });
    if (!result.ok) {
      say(`清空失败：${result.message}`);
      return false;
    }
    invalidatePreference();
    previousUndo.clear();
    memoryCard.value = null;
    lastSavedPreference.value = null;
    preferenceNotice.value = null;
    refreshSaved();
    say("已清空已保存偏好。作品、历史与当前声音不会因此改变。");
    return true;
  }

  function disablePreferencesForTask(): void {
    invalidatePreference();
    preferencesDisabled.value = true;
    if (preferenceNotice.value) {
      preferenceNotice.value = {
        ...preferenceNotice.value,
        hints: [],
        summary: "",
        disabledForTask: true,
        approvedForSend: false,
        approvedSummary: null,
      };
    }
    say("本次不使用已保存偏好；已试听版本不变，之后的建议从更中性的起点出发。");
  }

  function allowPreferenceForModel(): void {
    const notice = preferenceNotice.value;
    if (!notice || notice.hints.length === 0) return;
    preferenceNotice.value = {
      ...notice,
      approvedForSend: true,
      approvedSummary: minimalPreferenceSummary(notice.hints),
    };
  }

  async function setInteractionPreference(
    option: InteractionPreferenceRecord["option"],
    value: string,
  ): Promise<boolean> {
    const input = { kind: "interaction" as const, option, value };
    const preview = store.preview(input);
    if (!preview.ok) {
      say(`保存界面偏好失败：${preview.message}`);
      return false;
    }
    const { existing, storeRevision } = preview.preview;
    const saved = await store.save(input, {
      expectedStoreRevision: storeRevision,
      ...(existing ? { expectedId: existing.id, expectedExistingRevision: existing.revision } : {}),
    });
    if (!saved.ok) {
      say(`保存界面偏好失败：${saved.message}`);
      return false;
    }
    refreshSaved();
    say(`已保存界面偏好：${option === "detail" ? "说明详细程度" : "盲听标签"} · ${value}。`);
    return true;
  }

  return {
    previewMemory,
    setMemoryDraft,
    confirmMemory,
    previousUndo,
    cancelMemory,
    undoLastSavedPreference,
    deletePreference,
    clearPreferences,
    disablePreferencesForTask,
    allowPreferenceForModel,
    setInteractionPreference,
  };
}
export type AgentMemory = ReturnType<typeof createAgentMemory>;
