import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { dictionary, type Patch } from "../../core/live/parameters";
import { cleanPhrase, diagnoseNative, liveTargetLabel, parseNativeIntent } from "../../core/live/assistantRules";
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
import type { nativeClient } from "./nativeClient";
import type { NativeSnapshot } from "./nativeProtocol";

export { formatChange, formatPatch };

export type AssistantPort = Pick<
  ReturnType<typeof nativeClient>,
  "snapshot" | "caps" | "pending" | "lastReceipt" | "muting" | "stopping" | "edit"
>;
export interface NativeAssistantOptions {
  output?: () => string;
  storage?: Pick<Storage, "getItem" | "setItem">;
  transport?: typeof fetch;
}
type Action = "preview" | "restore" | "undo" | "redo";
type Flight = { id: string; action: Action; sent: Patch };
type Transcript = { role: "user" | "assistant"; text: string };
const conflict = "设备、参数或控制状态已变化，原建议和撤销记录已失效。请重新确认当前声音。";
const timeout = 60000;

export function nativeAssistant(
  port: AssistantPort,
  levels: () => NativeSnapshot["levels"],
  options: NativeAssistantOptions = {},
) {
  const { snapshot, caps, pending, lastReceipt, muting, stopping } = port;
  const draft = shallowRef<Change>();
  const preview = shallowRef<Change>();
  const transcript = ref<Transcript[]>([]);
  const history: Change[] = [];
  const future: Change[] = [];
  const note = ref("");
  const question = ref("");
  const waiting = ref(false);
  let base: NativeSnapshot | undefined;
  let flight: Flight | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let flightTimer: ReturnType<typeof setTimeout> | undefined;

  const { valid, pick, toneDraft, historyDraft, onlineDraft } = assistantDrafts(caps, history);
  const { pendingSave, deviceName, expireSave, proposeSave, confirmSave, cancelSave } = assistantSave(
    port,
    options,
    say,
  );
  const { abortOnline, clearOnline, reconcileOnline, disposeOnline, previewOnline, api } = assistantOnline({
    snapshot,
    levels,
    question,
    options,
    blocked,
    say,
    onlineDraft,
    unavailable: () => waiting.value || !!preview.value || !!pendingSave.value || !!draft.value,
    setDraft(s, change) {
      base = s;
      draft.value = change;
      armDraftExpiry();
    },
  });
  const { onlineSending } = api;

  function say(text: string, record = true) {
    note.value = text;
    if (record && text) transcript.value = [...transcript.value.slice(-19), { role: "assistant", text }];
  }
  function clearTimers() {
    clearTimeout(expiry);
    clearTimeout(previewTimer);
    clearTimeout(flightTimer);
    expiry = previewTimer = flightTimer = undefined;
  }
  function blocked(s = snapshot.value): string {
    if (!s || s.mode !== "loopback" || !s.inputId || s.state !== "running" || stopping.value)
      return "请先启动电脑声音。";
    if (muting.value || s.emergency || s.params.mute) return "当前已静音，助手不会解除静音。";
    if (s.outputSuppressed || !s.outputId) return "当前只分析电脑声音，处理结果没有送到耳机。请先手动选择试听输出。";
    if (s.micId) return "当前还混入了麦克风，无法只调电脑声音。";
    if (s.params.bypass) return "当前为原声，请先手动开启增强。";
    return "";
  }
  const busy = computed(
    () => waiting.value || !!pending.value || stopping.value || muting.value || onlineSending.value,
  );
  const reason = computed(() => blocked());
  const targetLabel = computed(() => liveTargetLabel(snapshot.value, options.output?.() ?? ""));

  function invalidate() {
    clearTimers();
    abortOnline();
    clearOnline();
    base = flight = draft.value = preview.value = pendingSave.value = undefined;
    waiting.value = false;
    history.length = future.length = 0;
    say(conflict);
  }
  // 请求被快照越过、回执丢失或外部写入时，绝不自动补写或回滚。
  function reconcile() {
    const current = snapshot.value;
    const saveExpired = expireSave(current);
    reconcileOnline(current);
    if (!base) {
      if (saveExpired) say("当前声音或设备已变化，另存建议已失效，请重新描述。");
      return;
    }
    const s = snapshot.value;
    if (!s || !sameTarget(base, s) || blocked(s)) return invalidate();
    if (!flight) {
      if (
        pending.value ||
        s.revision !== base.revision ||
        (draft.value && !valid(s, draft.value.after)) ||
        (preview.value && !valid(s, preview.value.before))
      )
        return invalidate();
      return;
    }
    const { id, action, sent } = flight;
    if (pending.value === id && s.revision === base.revision) return;
    const r = lastReceipt.value;
    const keys = Object.keys(sent);
    const actual = pick(s, keys);
    if (
      pending.value ||
      r?.requestId !== id ||
      r.status !== "applied" ||
      r.epoch !== s.epoch ||
      r.revision !== base.revision + 1 ||
      r.revision !== s.revision ||
      Object.keys(r.effectiveValues).length !== keys.length ||
      keys.some((key) => r.effectiveValues[key] !== actual[key]) ||
      (action !== "preview" && !samePatch(actual, sent)) ||
      (action === "preview" && !valid(s, actual))
    )
      return invalidate();
    base = s;
    flight = undefined;
    waiting.value = false;
    clearTimer("flight");
    const previous = draft.value;
    draft.value = undefined;
    preview.value = undefined;
    if (action === "preview") {
      const before = previous?.before ?? pick(s, keys);
      const origin = previous?.origin ?? before;
      if (samePatch(before, actual)) {
        say("宿主没有改变参数。");
        return;
      }
      preview.value = { before, after: actual, origin };
      armPreviewExpiry();
      say(`试听中 · ${formatChange(before, actual)}。请听后选择保留或还原。`);
    } else if (action === "restore") {
      say(`已还原 · ${formatPatch(actual)}。`);
    } else {
      if (action === "undo") future.push(history.pop()!);
      if (action === "redo") history.push(future.pop()!);
      say(`${action === "undo" ? "已撤销" : "已重做"} · ${formatPatch(actual)}。`);
    }
  }
  function clearTimer(kind: "draft" | "flight" | "preview") {
    if (kind === "draft") {
      clearTimeout(expiry);
      expiry = undefined;
    } else if (kind === "preview") {
      clearTimeout(previewTimer);
      previewTimer = undefined;
    } else {
      clearTimeout(flightTimer);
      flightTimer = undefined;
    }
  }
  watch([snapshot, caps, pending, lastReceipt, muting, stopping], reconcile);
  onScopeDispose(() => {
    clearTimers();
    disposeOnline();
  });

  function armExpiry() {
    clearTimer("flight");
    flightTimer = setTimeout(() => {
      if (!flight) return;
      flight = undefined;
      waiting.value = false;
      base = undefined;
      clearTimer("preview");
      clearOnline();
      draft.value = preview.value = pendingSave.value = undefined;
      history.length = future.length = 0;
      say("等待本机确认超时，建议已过期，请重新描述听感。");
    }, timeout);
  }
  function armPreviewExpiry() {
    clearTimer("preview");
    previewTimer = setTimeout(() => {
      previewTimer = undefined;
      if (!preview.value) return;
      preview.value = undefined;
      base = undefined;
      history.length = future.length = 0;
      say("试听建议已过期，请重新描述听感。");
    }, timeout);
  }
  function send(action: Action, patch: Patch) {
    if (!base || busy.value || !valid(base, patch)) return invalidate();
    clearTimer("draft");
    clearTimer("preview");
    clearTimer("flight");
    waiting.value = true;
    note.value = "等待本机确认参数…";
    const sent: Patch = { ...patch };
    void port.edit({ ...patch });
    if (!pending.value) return invalidate();
    flight = { id: pending.value, action, sent };
    armExpiry();
  }
  function act(action: Action | "keep") {
    reconcile();
    if (busy.value || !base) return;
    if (action === "preview" && draft.value) {
      const change = draft.value;
      const row = (levels() ?? snapshot.value?.levels)?.[0];
      const increase = Math.max(
        0,
        ...Object.entries(change.after)
          .filter(([id, value]) => dictionary.get(id)?.unit === "dB" && value > (change.before[id] ?? value))
          .map(([id, value]) => value - change.before[id]!),
      );
      if (row && increase > 0 && Math.max(row[2] ?? 0, row[3] ?? 0) >= (increase > 2 ? Math.pow(10, -6 / 20) : 1)) {
        clearTimer("draft");
        draft.value = undefined;
        say("输入峰值已升高，请先降低音源音量，再重新生成建议。");
        return;
      }
      return send("preview", change.after);
    }
    if (preview.value) {
      if (action === "restore" || action === "undo") return send("restore", preview.value.before);
      if (action === "keep") {
        clearTimer("preview");
        const kept = preview.value;
        history.push(kept);
        future.length = 0;
        preview.value = undefined;
        say(`已保留 · ${formatPatch(kept.after)}。可以说“再轻一半”或“撤销刚才那步”。`);
      }
      return;
    }
    if (action === "undo" && history.length) return send("undo", { ...history.at(-1)!.before });
    if (action === "redo" && future.length) return send("redo", { ...future.at(-1)!.after });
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
      clearTimers();
      draft.value = undefined;
      pendingSave.value = undefined;
      say("请用 250 字以内描述一项调整。");
      return;
    }
    const input = cleanPhrase(text);
    const intent = parseNativeIntent(text);
    if (intent.kind === "diagnose") {
      clearTimer("draft");
      draft.value = undefined;
      pendingSave.value = undefined;
      const report = diagnoseNative(snapshot.value, levels() ?? snapshot.value?.levels ?? null, {
        muting: muting.value,
        output: deviceName(),
      });
      say(report.text);
      return;
    }
    if (intent.kind === "forbidden") {
      const goal = goals.find(([phrase]) => phrase === text.trim() || phrase === input);
      if (goal) {
        clearTimer("draft");
        draft.value = undefined;
        pendingSave.value = undefined;
        previewOnline(goal[0]);
        return;
      }
      clearTimer("draft");
      draft.value = undefined;
      say(intent.text);
      return;
    }
    if (preview.value) {
      if (intent.kind === "keep") return act("keep");
      if (intent.kind === "restore" || intent.kind === "undo") return act("restore");
      say("请先保留或还原当前试听。");
      return;
    }
    if (pendingSave.value) {
      if (intent.kind === "keep") return confirmSave();
      if (intent.kind === "restore" || intent.kind === "undo") return cancelSave();
      pendingSave.value = undefined;
    }
    if (intent.kind === "clarify") {
      clearTimer("draft");
      draft.value = undefined;
      say(intent.text);
      return;
    }
    if (intent.kind === "save") {
      clearTimer("draft");
      draft.value = undefined;
      proposeSave(intent.name);
      return;
    }
    const s = snapshot.value;
    if (!s || reason.value) {
      clearTimer("draft");
      draft.value = undefined;
      say(reason.value || "请先启动电脑声音。");
      return;
    }
    if (intent.kind === "keep" && draft.value) {
      say("请先点击“试听”，再选择保留或还原。");
      return;
    }
    if (intent.kind === "restore" && draft.value) {
      clearTimer("draft");
      draft.value = undefined;
      base = undefined;
      say("已取消当前建议。");
      return;
    }
    const row = (levels() ?? s.levels)?.[0];
    const peak = row ? Math.max(row[2] ?? 0, row[3] ?? 0) : undefined;
    clearTimer("draft");
    draft.value = undefined;
    if (intent.kind === "undo" || intent.kind === "redo" || intent.kind === "keep" || intent.kind === "restore") {
      if (intent.kind === "keep") {
        say("当前没有待确认的试听或另存。");
        return;
      }
      if (intent.kind === "restore") {
        say("当前没有待确认的试听或另存。");
        return;
      }
      const direction = intent.kind;
      if ((direction === "undo" ? history : future).length) {
        act(direction);
        return;
      }
      say("当前电脑声音没有可用的助手记录。");
      return;
    }
    if (intent.kind === "audition") {
      say("当前没有可试听的建议，请先描述听感。");
      return;
    }
    if (intent.kind === "half" || intent.kind === "more") {
      const change = historyDraft(intent.kind, s, peak);
      if (typeof change === "string") {
        say(change);
        return;
      }
      base = s;
      draft.value = change;
      const prefix = intent.kind === "half" ? "已计算减半" : "已计算加强";
      say(`${prefix}：${formatChange(change.before, change.after)}。点击“试听”对比后再决定保留。`);
      armDraftExpiry();
      return;
    }
    if (intent.kind === "tone") {
      const change = toneDraft(intent, s, peak);
      if (typeof change === "string") {
        say(change);
        return;
      }
      base = s;
      draft.value = change;
      const high = peak !== undefined && peak > Math.pow(10, -6 / 20);
      const prefix = high && intent.speech === 1 ? "峰值较高，已收窄提升幅度。" : "";
      say(`${prefix}${formatChange(change.before, change.after)}。只调整所选节点，不改变其他频段与系统音量。`);
      armDraftExpiry();
      return;
    }
    const goal = goals.find(([phrase]) => phrase === text.trim() || phrase === input);
    if (goal) {
      previewOnline(goal[0]);
      return;
    }
    say("离线助手目前支持人声频段与空间宽度调整，例如“歌声靠前一点，低音别动”或“有点空，空间感收一点”。");
  }
  function armDraftExpiry() {
    clearTimer("draft");
    expiry = setTimeout(() => {
      draft.value = undefined;
      base = undefined;
      say("建议已过期，请重新描述听感。");
    }, timeout);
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
    waiting,
    targetLabel,
    transcript,
    pendingSave,
    ...api,
    confirmSave,
    cancelSave,
    previewOnline,
  };
}
