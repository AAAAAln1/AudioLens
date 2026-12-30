import { computed, onScopeDispose, ref, watch } from "vue";
import type { Patch } from "../../core/live/parameters";
import { cleanPhrase, diagnoseNative, liveTargetLabel, parseNativeIntent } from "../../core/live/assistantRules";
import { buildLiveProposal } from "../../core/live/liveProposals";
import { livePreferences } from "./assistant";
import { control } from "./systemEqualizer";
import { goals } from "./modelGateway";
import {
  assistantDrafts,
  formatChange,
  formatPatch,
  samePatch,
  sameTarget,
  type Change,
} from "./nativeAssistantDrafts";
import { assistantOnline } from "./nativeAssistantOnline";
import { assistantSave } from "./nativeAssistantSave";
import { nativeAudition, type Choice } from "./nativeAudition";
import type { nativeClient } from "./nativeClient";
import type { NativeSnapshot } from "./nativeProtocol";

export { formatChange, formatPatch };
export type AssistantPort = Pick<
  ReturnType<typeof nativeClient>,
  "snapshot" | "caps" | "pending" | "lastReceipt" | "muting" | "stopping" | "edit"
> & {
  temporary?: (base: NativeSnapshot | undefined) => void;
  uncertain?: () => void;
  restricted?: () => boolean;
  pageAudio?: boolean;
  registerExit?: (exit: (() => Promise<boolean>) | undefined) => void;
};
export interface NativeAssistantOptions {
  output?: () => string;
  storage?: Pick<Storage, "getItem" | "setItem">;
  transport?: typeof fetch;
  persistConfirmed?: () => boolean;
}
type Action = "preview" | "restore" | "undo" | "redo" | "keep";
type Transcript = { role: "user" | "assistant"; text: string };
export function nativeAssistant(
  port: AssistantPort,
  levels: () => NativeSnapshot["levels"],
  options: NativeAssistantOptions = {},
) {
  const { snapshot, caps, pending, lastReceipt, muting, stopping } = port;
  const transcript = ref<Transcript[]>([]);
  const history: Change[] = [];
  const future: Change[] = [];
  const note = ref("");
  const question = ref("");
  const localDraft = ref(false);
  let base: NativeSnapshot | undefined;
  let capability = "";
  const protectedKeys = new Set<string>();
  let flight: { id: string; action: "undo" | "redo"; sent: Patch } | undefined;
  let timer: number | undefined;
  const { valid, pick, toneDraft, historyDraft, onlineDraft } = assistantDrafts(caps, history);
  const { pendingSave, deviceName, expireSave, proposeSave, confirmSave, cancelSave } = assistantSave(
    port,
    options,
    say,
  );
  const session = nativeAudition(port, options, {
    blocked,
    valid,
    protectedKeys,
    peak,
    say,
    invalidate,
    settled(s, kept) {
      bind(s);
      if (kept) {
        history.push(kept);
        future.length = 0;
      }
    },
  });
  const { draft, preview, choices, waiting, warning, retry } = session;
  const { abortOnline, clearOnline, reconcileOnline, disposeOnline, previewOnline, api } = assistantOnline({
    snapshot,
    levels,
    question,
    options,
    blocked,
    say,
    onlineDraft,
    capability: () => JSON.stringify(caps.value),
    unavailable: () =>
      waiting.value || !!pending.value || !!preview.value || !!pendingSave.value || !!draft.value || !!choices.value,
    setDraft(s, changes) {
      protectedKeys.clear();
      localDraft.value = false;
      propose(
        s,
        changes.map((change, index) => ({
          id: `c${index + 1}`,
          label: formatChange(change.before, change.after),
          change,
        })),
      );
    },
  });
  const busy = computed(
    () => waiting.value || !!pending.value || stopping.value || muting.value || api.onlineSending.value,
  );
  const reason = computed(() => blocked());
  const targetLabel = computed(() =>
    port.pageAudio ? "正在调 · 网页体验 · 当前页面音源" : liveTargetLabel(snapshot.value, options.output?.() ?? ""),
  );
  function say(text: string, record = true) {
    note.value = text;
    if (record && text) transcript.value = [...transcript.value.slice(-19), { role: "assistant", text }];
  }
  function peak() {
    const row = (levels() ?? snapshot.value?.levels)?.[0];
    return row ? Math.max(row[2] ?? 0, row[3] ?? 0) : undefined;
  }
  function blocked(s = snapshot.value): string {
    if (!s || s.mode !== "loopback" || !s.inputId || s.state !== "running" || stopping.value)
      return "请先启动电脑声音。";
    if (muting.value || s.emergency || s.params.mute) return "当前已静音，助手不会解除静音。";
    if (s.outputSuppressed || !s.outputId || s.params.send0 === 0)
      return "当前只分析电脑声音，处理结果没有送到耳机。请先手动选择试听输出。";
    if (s.micId) return "当前还混入了麦克风，无法只调电脑声音。";
    if (s.params.bypass) return "当前为原声，请先手动开启增强。";
    if (s.recording !== "off" || port.restricted?.()) return "当前录音、授权或试调状态待核对，已停止写入。";
    if (base && capability !== JSON.stringify(caps.value)) return "设备能力已变化。";
    return "";
  }
  function bind(s: NativeSnapshot) {
    base = s;
    capability = JSON.stringify(caps.value);
  }
  function invalidate() {
    window.clearTimeout(timer);
    abortOnline();
    clearOnline();
    const uncertain = session.active() || !!flight;
    session.reset();
    base = flight = pendingSave.value = undefined;
    history.length = future.length = 0;
    say(`设备、参数或控制状态已变化，原建议和撤销记录已失效。${uncertain ? "状态待核对。" : "请重新确认当前声音。"}`);
  }
  function reconcile() {
    const s = snapshot.value;
    if (expireSave(s)) say("当前声音或设备已变化，另存建议已失效，请重新描述。");
    reconcileOnline(s);
    if (session.active()) return session.reconcile();
    if (!base) return;
    if (!s || !sameTarget(base, s) || blocked(s)) return invalidate();
    if (!flight) {
      if (pending.value || s.revision !== base.revision || !samePatch(s.params, base.params)) invalidate();
      return;
    }
    const { id, action, sent } = flight;
    if (pending.value === id && (s.revision === base.revision || s.revision === base.revision + 1)) return;
    const r = lastReceipt.value;
    if (
      pending.value ||
      r?.requestId !== id ||
      r.status !== "applied" ||
      r.epoch !== s.epoch ||
      r.revision !== base.revision + 1 ||
      r.revision !== s.revision ||
      !samePatch(r.effectiveValues, sent) ||
      !samePatch(pick(s, Object.keys(sent)), sent)
    )
      return invalidate();
    bind(s);
    flight = undefined;
    waiting.value = false;
    window.clearTimeout(timer);
    if (action === "undo") future.push(history.pop()!);
    else history.push(future.pop()!);
    say(`${action === "undo" ? "已撤销" : "已重做"} · ${formatPatch(sent)}。`);
  }
  watch([snapshot, caps, pending, lastReceipt, muting, stopping, () => port.restricted?.()], reconcile);
  function propose(s: NativeSnapshot, list: Choice[]) {
    if (!session.active()) bind(s);
    session.propose(s, list);
  }
  function actChoice(id: string) {
    reconcile();
    if (!base || (busy.value && !session.active())) return;
    session.listen(id);
  }
  function cancelDraft() {
    if (session.active()) {
      void session.exit();
      return;
    }
    session.clearDraft();
    say("已取消当前建议。");
  }
  function act(action: Action) {
    reconcile();
    if (!base || busy.value) return;
    if (action === "preview") return session.listen(choices.value?.options[0]?.id);
    if (action === "restore" || (action === "undo" && session.active())) return cancelDraft();
    if (action === "keep") return session.keep();
    if (session.active()) return;
    const sent = action === "undo" ? history.at(-1)?.before : future.at(-1)?.after;
    if (!sent || !valid(base, sent)) return;
    session.clearDraft();
    waiting.value = true;
    note.value = "等待本机确认参数…";
    void port.edit({ ...sent });
    if (!pending.value) return invalidate();
    flight = { id: pending.value, action, sent };
    timer = window.setTimeout(invalidate, 60000);
  }
  function ask(text: string) {
    if (busy.value) return;
    const prior = base;
    reconcile();
    if (prior && !base) return;
    question.value = text;
    transcript.value = [...transcript.value.slice(-19), { role: "user", text: text.slice(0, 250) }];
    abortOnline();
    clearOnline();
    if (text.length > 250) {
      if (!session.active()) session.clearDraft();
      pendingSave.value = undefined;
      return say("请用 250 字以内描述一项调整。");
    }
    const input = cleanPhrase(text);
    const intent = parseNativeIntent(text);
    if (!session.active()) protectedKeys.clear();
    for (const [key, names] of Object.entries({
      speech: "歌声|人声|对白",
      bass: "低频|低音",
      treble: "高频|高音",
      width: "空间感|宽度",
    })) {
      if (new RegExp(`(?:${names})(?:别动|不变|保持原样|还是原样)`).test(input)) protectedKeys.add(key);
    }
    const s = snapshot.value;
    if (!session.active() && intent.kind !== "audition" && intent.kind !== "keep" && intent.kind !== "restore")
      session.clearDraft();
    if (intent.kind === "diagnose") {
      pendingSave.value = undefined;
      const report = diagnoseNative(s, levels() ?? s?.levels ?? null, { muting: muting.value, output: deviceName() });
      const r = lastReceipt.value;
      const verified = s && r?.status === "applied" && r.epoch === s.epoch && r.revision === s.revision;
      return say(
        `${report.text} 通道 ${s?.channelId ?? "未知"}，最近回执${verified ? "与当前修订一致" : "未知或待核对"}。`,
      );
    }
    if (pendingSave.value) {
      if (intent.kind === "keep") return confirmSave();
      if (intent.kind === "restore" || intent.kind === "undo") return cancelSave();
      pendingSave.value = undefined;
    }
    if (intent.kind === "audition") {
      if (!intent.index && choices.value) return say("当前有两套方案，请选择试听 1 或试听 2。");
      if (choices.value || draft.value || preview.value) return say("请点击对应的试听按钮，发送消息不会切换声音。");
      return say("当前没有可试听的建议，请先描述听感。");
    }
    if (intent.kind === "keep" || intent.kind === "restore" || (session.active() && intent.kind === "undo")) {
      if (session.active()) {
        if (intent.kind === "keep") return act("keep");
        void session.exit(input === "都不喜欢");
        return;
      }
      if (draft.value || choices.value)
        return intent.kind === "keep" ? say("请先点击试听，再决定是否保留。") : cancelDraft();
      return say("当前没有待确认的试听或另存。");
    }
    if (intent.kind === "clarify") return say(intent.text);
    if (session.active() && /^(按)?上一版(来)?(低频还是原样)?$/.test(input)) {
      const id = session.previous();
      const choice = choices.value?.options.find((c) => c.id === id);
      if (!choice || (input.includes("低频") && Object.hasOwn(choice.change.after, "bass")))
        return say("没有符合保护要求的上一版。");
      return say(`上一版是方案 ${id?.slice(1)}，请点击对应试听按钮。`);
    }
    if (session.active() && !["half", "more", "tone", "numeric", "comfort"].includes(intent.kind))
      return say("请先保留或还原当前试听。");
    if (intent.kind === "save") return proposeSave(intent.name);
    const goal = goals.find(([phrase]) => phrase === text.trim() || phrase === input);
    if (intent.kind === "forbidden") return goal ? previewOnline(goal[0]) : say(intent.text);
    if (!s || reason.value) return say(reason.value || "请先启动电脑声音。");
    if (intent.kind === "undo" || intent.kind === "redo") {
      if ((intent.kind === "undo" ? history : future).length) return act(intent.kind);
      return say("当前电脑声音没有可用的助手记录。");
    }
    if (
      session.active() &&
      protectedKeys.size &&
      (choices.value?.options.some((c) => Object.keys(c.change.after).some((key) => protectedKeys.has(key))) ||
        Object.keys(preview.value?.after ?? {}).some(
          (key) => protectedKeys.has(key) && preview.value?.before[key] !== preview.value?.after[key],
        ))
    )
      return say("本轮试听涉及你刚指定的保护项，请先还原再调整。");
    localDraft.value = true;
    if (intent.kind === "numeric" || intent.kind === "comfort") {
      const proposal = buildLiveProposal({
        text,
        preferences: livePreferences(text),
        control(id) {
          const info = control(s, caps.value, id);
          return { ...info, current: info.value!, unit: info.unit ?? "", label: info.name };
        },
      });
      const list: Choice[] = [];
      for (const { id, label, patch } of proposal.candidates) {
        if (!valid(s, patch) || Object.keys(patch).some((key) => protectedKeys.has(key))) continue;
        const before = pick(s, Object.keys(patch));
        list.push({ id, label, change: { before, after: { ...patch }, origin: before } });
      }
      if (!list.length) return say(proposal.kind === "none" ? proposal.message : "当前设备或保护范围不支持该调整。");
      propose(s, list);
      return say(proposal.message);
    }
    if (intent.kind === "tone" || intent.kind === "half" || intent.kind === "more") {
      const high = (peak() ?? 0) > 10 ** (-6 / 20);
      const change =
        intent.kind === "tone" ? toneDraft(intent, s, peak()) : historyDraft(intent.kind, s, peak(), preview.value);
      if (typeof change === "string") return say(change);
      if (Object.keys(change.after).some((key) => protectedKeys.has(key)))
        return say("该调整涉及本轮保护项，请先还原再调整。");
      propose(s, [{ id: "c1", label: "", change }]);
      const prefix = intent.kind === "tone" && high && intent.speech === 1 ? "峰值较高，已收窄提升幅度。" : "";
      return say(`${prefix}${formatChange(change.before, change.after)}。只调整所选节点，不改变其他频段与系统音量。`);
    }
    if (goal) return previewOnline(goal[0]);
    say("离线助手支持人声频段与空间宽度调整，例如“歌声靠前一点，低音别动”或“有点空，空间感收一点”。");
  }
  function exit() {
    abortOnline();
    clearOnline();
    pendingSave.value = undefined;
    return session.exit();
  }
  port.registerExit?.(exit);
  onScopeDispose(() => {
    port.registerExit?.(undefined);
    window.clearTimeout(timer);
    session.clearDraft();
    session.dispose();
    disposeOnline();
  });
  function retrySave() {
    reconcile();
    if (base && !busy.value) session.retrySave();
  }
  return {
    ask,
    act,
    busy,
    reason,
    note,
    question,
    draft,
    preview,
    confirmedTrack: session.confirmedTrack,
    pendingTrack: session.pendingTrack,
    expiresAt: session.expiresAt,
    receiptText: session.receiptText,
    choices,
    actChoice,
    cancelDraft,
    waiting,
    warning,
    retry,
    retrySave,
    localDraft,
    extend: session.extend,
    targetLabel,
    transcript,
    pendingSave,
    ...api,
    confirmSave,
    cancelSave,
    previewOnline,
    exit,
  };
}
