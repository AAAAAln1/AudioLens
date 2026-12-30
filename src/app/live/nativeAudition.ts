import { ref, shallowRef } from "vue";
import { createLiveAudition, type LiveAuditionController, type LiveAuditionState } from "../../core/live/liveAudition";
import { clearLiveTemporary, liveTargetKey, markLiveTemporary } from "../../core/live/liveOwnership";
import { dictionary, type Patch } from "../../core/live/parameters";
import type { AssistantPort, NativeAssistantOptions } from "./nativeAssistant";
import { formatChange, formatPatch, sameTarget, type Change } from "./nativeAssistantDrafts";
import type { NativeSnapshot } from "./nativeProtocol";

export type Choice = { id: string; label: string; change: Change };
export function nativeAudition(
  port: AssistantPort,
  options: NativeAssistantOptions,
  context: {
    blocked: (s: NativeSnapshot) => string;
    valid: (s: NativeSnapshot, patch: Patch) => boolean;
    protectedKeys: ReadonlySet<string>;
    peak: () => number | undefined;
    say: (text: string, record?: boolean) => void;
    settled: (s: NativeSnapshot, kept?: Change) => void;
    invalidate: () => void;
  },
) {
  const draft = shallowRef<Change>();
  const choices = shallowRef<{ options: Choice[]; activeId?: string }>();
  const preview = shallowRef<Change>();
  const waiting = ref(false);
  const confirmedTrack = ref<string | null>(null);
  const pendingTrack = ref<string | null>(null);
  const expiresAt = ref<number | null>(null);
  const receiptText = ref("");
  const warning = ref(false);
  const retry = ref(false);
  const { say, valid, blocked } = context;
  let controller: LiveAuditionController | undefined;
  let expiry: number | undefined;
  let initial: NativeSnapshot | undefined;
  let previousId: string | undefined;
  let resolveExit: ((ok: boolean) => void) | undefined;
  let exiting: Promise<boolean> | undefined;
  let feedback = false;
  let generation = 0;
  function clearDraft() {
    window.clearTimeout(expiry);
    draft.value = choices.value = undefined;
  }
  function finish(ok: boolean) {
    clearDraft();
    preview.value = initial = controller = previousId = undefined;
    waiting.value = warning.value = false;
    pendingTrack.value = confirmedTrack.value = expiresAt.value = null;
    receiptText.value = "";
    resolveExit?.(ok);
    resolveExit = exiting = undefined;
    feedback = false;
  }
  function reset() {
    const active = controller;
    generation++;
    finish(false);
    active?.destroy();
    retry.value = false;
  }
  function propose(s: NativeSnapshot, list: Choice[]) {
    clearDraft();
    if (list.length === 1) draft.value = list[0]!.change;
    else choices.value = { options: list };
    if (controller) {
      controller.replaceCandidates(
        list.map(({ id, change }) => ({ id, patch: { ...preview.value?.after, ...change.after } })),
      );
      return;
    }
    initial = s;
    expiry = window.setTimeout(() => {
      clearDraft();
      say("建议已过期，请重新描述听感。");
    }, 60000);
  }
  function flush() {
    retry.value = options.persistConfirmed?.() === false;
    if (retry.value) say("声音已保留，但本机记忆失败，可重试保存。");
  }
  function onState(state: LiveAuditionState) {
    const s = port.snapshot.value;
    if (state.phase === "invalid" || state.phase === "unknown") {
      context.invalidate();
      if (state.message.includes("超时")) say("等待本机确认超时，试听已过期，状态待核对。");
      port.uncertain?.();
      return;
    }
    if (!s || !initial) return;
    waiting.value = state.phase === "waiting";
    warning.value = state.warning;
    pendingTrack.value = waiting.value ? (state.flight?.candidateId ?? null) : null;
    if (state.phase === "waiting") return say(state.message, false);
    if (state.phase === "restored" || state.phase === "kept") {
      const kept = state.keptRecord;
      clearLiveTemporary(liveTargetKey(initial));
      port.temporary?.(undefined);
      context.settled(s, kept ?? undefined);
      say(
        kept
          ? `已保留当前 · ${formatPatch(kept.after)}。`
          : state.message + (feedback ? "你希望哪部分听起来不同？" : ""),
      );
      finish(true);
      if (kept) flush();
      return;
    }
    if (state.phase === "idle" && state.message) {
      clearLiveTemporary(liveTargetKey(initial));
      port.temporary?.(undefined);
      finish(true);
      say(state.message);
      return;
    }
    if (state.phase !== "preview") return;
    if (state.warning) return;
    if (exiting || state.expiresAt === null) {
      context.invalidate();
      port.uncertain?.();
      return;
    }
    draft.value = undefined;
    confirmedTrack.value = state.activeId;
    const oldId = choices.value?.activeId;
    if (choices.value && state.activeId) {
      if (oldId && oldId !== state.activeId) previousId = oldId;
      choices.value = { ...choices.value, activeId: state.activeId };
    }
    const before = { ...state.baseParams };
    const after = { ...state.liveValues };
    preview.value = { before, after, origin: { ...before, ...origin } };
    // 切换回执留在当前卡内，只有保留或还原时才追加会话结果。
    expiresAt.value = state.expiresAt;
    receiptText.value =
      state.activeId === "before"
        ? "正在听调前设置。"
        : `${state.message} ${formatChange(before, after) || "参数没有变化"}`;
    say(receiptText.value, false);
  }
  let origin: Patch = {};
  function begin(s: NativeSnapshot, list: Choice[]) {
    const base = initial!;
    const key = liveTargetKey(base);
    const version = ++generation;
    origin = { ...list[0]!.change.origin };
    const candidates = list.map(({ id, label, change }) => ({ id, label, patch: change.after }));
    controller = createLiveAudition({
      candidates,
      protectedKeys: [...context.protectedKeys],
      origin,
      port: {
        now: Date.now,
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: (id) => window.clearTimeout(id),
        snapshot() {
          const current = port.snapshot.value;
          if (!current) return null;
          return {
            targetKey: key,
            epoch: current.epoch,
            revision: current.revision,
            params: current.params,
            blocked: !sameTarget(base, current) || !!blocked(current) || !valid(current, list[0]!.change.before),
          };
        },
        write(patch) {
          const current = port.snapshot.value;
          if (!current || port.pending.value || !valid(current, patch) || !safePeak(current, patch, base)) return null;
          // 在 edit 之前锁住归属，覆盖同步 watcher 和先到的轮询快照。
          markLiveTemporary(key);
          port.temporary?.(s);
          void port.edit(patch);
          return port.pending.value || null;
        },
      },
      onState: (state) => {
        if (version === generation) onState(state);
      },
    });
  }
  function safePeak(s: NativeSnapshot, patch: Patch, base: NativeSnapshot) {
    const increase = Math.max(
      0,
      ...Object.entries(patch).map(([key, value]) =>
        dictionary.get(key)?.unit === "dB" && value !== base.params[key] ? value - s.params[key]! : 0,
      ),
    );
    return !increase || (context.peak() ?? 0) < (increase > 2 ? 10 ** (-6 / 20) : 1);
  }
  function listen(id = "c1") {
    const s = port.snapshot.value;
    if (!s || !initial || blocked(s) || exiting) return;
    const list = choices.value?.options ?? (draft.value ? [{ id: "c1", label: "", change: draft.value }] : []);
    if ((!list.length || id === "before") && controller) {
      controller.audition(id);
      return;
    }
    const chosen = list.find((c) => c.id === id);
    if (chosen && Object.keys(chosen.change.after).some((key) => context.protectedKeys.has(key)))
      return say("此版本涉及保护项，请先还原。");
    if (!chosen || !valid(s, chosen.change.after)) return;
    if (!safePeak(s, chosen.change.after, initial)) return say("输入峰值已升高，请先降低音源音量，再重新生成建议。");
    window.clearTimeout(expiry);
    if (!controller) begin(s, list);
    controller?.audition(id);
  }
  function reconcile() {
    if (!controller) return;
    const receipt = port.lastReceipt.value;
    const s = port.snapshot.value;
    const validReceipt = s && receipt?.status === "applied" && !valid(s, receipt.effectiveValues) ? null : receipt;
    controller.reconcile(port.pending.value, validReceipt);
  }
  function exit(askFeedback = false): Promise<boolean> {
    if (exiting) return exiting;
    if (!controller) {
      clearDraft();
      return Promise.resolve(true);
    }
    feedback = askFeedback;
    const result = new Promise<boolean>((resolve) => {
      resolveExit = resolve;
    });
    exiting = result;
    controller.restore();
    return result;
  }
  function keep() {
    if (!controller?.keep().ok && controller) say("当前没有可保留的已确认变化。");
  }
  function retrySave() {
    if (!retry.value) return;
    flush();
    if (!retry.value) say("本机记忆已保存。");
  }
  return {
    draft,
    confirmedTrack,
    pendingTrack,
    receiptText,
    expiresAt,
    choices,
    preview,
    waiting,
    warning,
    retry,
    propose,
    listen,
    exit,
    keep,
    reconcile,
    reset,
    retrySave,
    clearDraft,
    extend: () => controller?.extend(),
    previous: () => previousId,
    active: () => !!controller,
    dispose: () => controller?.dispose(),
  };
}
