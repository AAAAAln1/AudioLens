import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { createApprovalRequest, createApprovalToken, isApprovalActive } from "../agent-approval";
import { dictionary, type Patch } from "../../core/live/parameters";
import {
  cleanPhrase,
  diagnoseNative,
  liveTargetLabel,
  parseNativeIntent,
  type NativeIntent,
} from "../../core/live/assistantRules";
import { shortDeviceId } from "../../core/live/diagnosticsAdapters";
import { previewModel, type LiveModelPreview } from "./model";
import { goals, hasGateway, listModels, modelTimeout, suggest, type ModelChoice } from "./modelGateway";
import type { nativeClient } from "./nativeClient";
import { saveSoundAs, validatePresetName } from "./nativePresetSave";
import { transaction, type NativeSnapshot } from "./nativeProtocol";
import { control } from "./systemEqualizer";

export type AssistantPort = Pick<
  ReturnType<typeof nativeClient>,
  "snapshot" | "caps" | "pending" | "lastReceipt" | "muting" | "stopping" | "edit"
>;
export interface NativeAssistantOptions {
  output?: () => string;
  storage?: Pick<Storage, "getItem" | "setItem">;
  transport?: typeof fetch;
}
type Change = { before: Patch; after: Patch; origin: Patch };
type Action = "preview" | "restore" | "undo" | "redo";
type Flight = { id: string; action: Action; sent: Patch };
type SaveProposal = {
  name: string;
  outputId: string;
  channelId: string;
  sessionId: string;
  epoch: number;
  revision: number;
  device: string;
};
type Transcript = { role: "user" | "assistant"; text: string };
const conflict = "设备、参数或控制状态已变化，原建议和撤销记录已失效。请重新确认当前声音。";
const timeout = 60000;

function sameTarget(a: NativeSnapshot, b: NativeSnapshot) {
  return (
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.channelId === b.channelId &&
    a.mode === b.mode &&
    a.inputId === b.inputId &&
    a.outputId === b.outputId &&
    a.micId === b.micId &&
    a.micGainDb === b.micGainDb &&
    a.outputSuppressed === b.outputSuppressed &&
    a.rate === b.rate
  );
}

function sameSaveTarget(a: SaveProposal, b: NativeSnapshot) {
  return (
    a.outputId === b.outputId &&
    a.channelId === b.channelId &&
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.revision === b.revision
  );
}

function samePatch(a: Patch, b: Patch) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function roundStep(value: number, step: number) {
  const scale = 1 / step;
  return Number((Math.round(value * scale) / scale).toFixed(3));
}

function valueText(id: string, value: number) {
  const unit = dictionary.get(id)?.unit ?? "";
  return unit === "%" ? `${value}%` : `${value}${unit ? ` ${unit}` : ""}`;
}

function nameOf(id: string) {
  return dictionary.get(id)?.name ?? id;
}

export function formatPatch(patch: Patch) {
  return Object.entries(patch)
    .map(([id, value]) => `${nameOf(id)} ${valueText(id, value)}`)
    .join(" · ");
}

export function formatChange(before: Patch, after: Patch) {
  return Object.keys(after)
    .filter((id) => before[id] !== after[id])
    .map((id) => `${nameOf(id)} ${before[id] ?? 0} → ${valueText(id, after[id]!)}`)
    .join(" · ");
}

export function nativeAssistant(
  port: AssistantPort,
  levels: () => NativeSnapshot["levels"],
  options: NativeAssistantOptions = {},
) {
  const { snapshot, caps, pending, lastReceipt, muting, stopping } = port;
  const draft = shallowRef<Change>();
  const preview = shallowRef<Change>();
  const pendingSave = shallowRef<SaveProposal>();
  const online = shallowRef<LiveModelPreview>();
  const onlineChoices = shallowRef<ModelChoice[]>([]);
  const onlineModel = ref("");
  const onlineNotice = ref("");
  const onlineLoading = ref(false);
  const onlineSending = ref(false);
  const gatewayReady = ref(hasGateway());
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
  let onlineBase: NativeSnapshot | undefined;
  let onlineAbort: AbortController | undefined;
  let modelsAbort: AbortController | undefined;
  const transport: typeof fetch = options.transport ?? ((url, init) => fetch(url, init));

  function storage() {
    const selected = options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    if (!selected) throw Error("本地音效库不可用，未保存。");
    return selected;
  }
  function deviceName(s = snapshot.value) {
    const supplied = options.output?.().trim();
    if (supplied) return supplied;
    return s?.outputId ? `设备 ${shortDeviceId(s.outputId)}` : "当前输出设备";
  }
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
  function abortOnline() {
    const active = onlineAbort;
    onlineAbort = undefined;
    active?.abort();
    onlineSending.value = false;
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
    base = flight = draft.value = preview.value = pendingSave.value = online.value = undefined;
    onlineBase = undefined;
    waiting.value = false;
    history.length = future.length = 0;
    say(conflict);
  }
  function sameOnlineBase(a: NativeSnapshot, b: NativeSnapshot) {
    return sameTarget(a, b) && a.revision === b.revision;
  }
  function valid(s: NativeSnapshot, patch: Patch) {
    try {
      if (!patch || !Object.keys(patch).length) return false;
      transaction(s, caps.value, patch, "assistant");
      return true;
    } catch {
      return false;
    }
  }
  function pick(s: NativeSnapshot, keys: string[]) {
    const patch: Patch = {};
    for (const key of keys) patch[key] = s.params[key]!;
    return patch;
  }
  // 请求被快照越过、回执丢失或外部写入时，绝不自动补写或回滚。
  function reconcile() {
    let saveExpired = false;
    const saving = pendingSave.value;
    const current = snapshot.value;
    if (
      saving &&
      (!current || !sameSaveTarget(saving, current) || current.emergency || muting.value || stopping.value)
    ) {
      pendingSave.value = undefined;
      saveExpired = true;
    }
    if (onlineAbort) {
      if (!current || !onlineBase || !sameOnlineBase(onlineBase, current) || blocked(current)) {
        abortOnline();
        onlineNotice.value = "状态已变化，在线建议已丢弃，未应用任何改动。";
      }
    }
    if (online.value && (!current || !onlineBase || !sameOnlineBase(onlineBase, current) || blocked(current))) {
      online.value = undefined;
      onlineBase = undefined;
    }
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
    abortOnline();
    modelsAbort?.abort();
  });

  function armExpiry() {
    clearTimer("flight");
    flightTimer = setTimeout(() => {
      if (!flight) return;
      flight = undefined;
      waiting.value = false;
      base = undefined;
      clearTimer("preview");
      draft.value = preview.value = pendingSave.value = online.value = undefined;
      onlineBase = undefined;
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

  function toneDraft(intent: Extract<NativeIntent, { kind: "tone" }>, s: NativeSnapshot, peak?: number) {
    const keys: ("speech" | "width")[] = [];
    if (intent.speech) keys.push("speech");
    if (intent.width) keys.push("width");
    if (!keys.length) return "未识别调整目标，请描述人声或空间感。";
    const high = peak !== undefined && peak > Math.pow(10, -6 / 20);
    const before: Patch = {};
    const after: Patch = {};
    const origin: Patch = {};
    const last = history.at(-1);
    for (const key of keys) {
      const ctrl = control(s, caps.value, key);
      if (!ctrl.editable) return `当前设备不支持调节${key === "speech" ? "人声" : "空间宽度"}。`;
      const current = s.params[key]!;
      const direction = key === "speech" ? intent.speech! : intent.width!;
      const raw = key === "speech" ? current + (direction > 0 ? (high ? 2 : 4) : -4) : current + direction * 10;
      const target = roundStep(Math.min(ctrl.max, Math.max(ctrl.min, raw)), ctrl.step);
      if (target === current) return "当前范围或步进内没有可用的调整。";
      before[key] = current;
      after[key] = target;
      if (last && Object.hasOwn(last.after, key) && last.after[key] === current && Object.hasOwn(last.origin, key)) {
        const previousDelta = last.after[key]! - last.origin[key]!;
        const nextDelta = target - current;
        origin[key] =
          previousDelta !== 0 && Math.sign(previousDelta) === Math.sign(nextDelta) ? last.origin[key]! : current;
      } else origin[key] = current;
    }
    if (intent.speech && intent.speech > 0 && peak !== undefined && peak >= 1)
      return "输入已达满幅，请先降低音源音量。";
    if (!valid(s, after)) return "当前范围或步进内没有可用的调整。";
    return { before, after, origin } satisfies Change;
  }
  function historyDraft(kind: "half" | "more", s: NativeSnapshot, peak?: number) {
    const last = history.at(-1);
    if (!last) return kind === "half" ? "没有可减半的已保留调整。" : "没有可继续加强的已保留调整。";
    const keys = Object.keys(last.after).filter(
      (key) => last.after[key] !== last.origin[key] || last.before[key] !== last.after[key],
    );
    if (!keys.length) return "上次调整没有可调幅度。";
    const before: Patch = {};
    const after: Patch = {};
    const origin: Patch = {};
    for (const key of keys) {
      if (s.params[key] !== last.after[key]) return "上次调整已失效，请重新描述听感。";
      const ctrl = control(s, caps.value, key);
      if (!ctrl.editable) return `当前设备不支持调节${key === "speech" ? "人声" : "空间宽度"}。`;
      const current = last.after[key]!;
      const originValue = last.origin[key] ?? last.before[key]!;
      const raw = kind === "half" ? current + (current - originValue) * -0.5 : current + (current - originValue);
      const target = roundStep(Math.min(ctrl.max, Math.max(ctrl.min, raw)), ctrl.step);
      if (target === current) continue;
      before[key] = current;
      after[key] = target;
      origin[key] = originValue;
    }
    if (!Object.keys(after).length)
      return kind === "half" ? "已经回到上次调整前的状态，无需再减半。" : "当前范围或步进内没有可用的调整。";
    if (kind === "more") {
      const increases = Object.entries(after)
        .filter(([id, value]) => dictionary.get(id)?.unit === "dB" && value > before[id]!)
        .map(([id, value]) => value - before[id]!);
      if (increases.length && peak !== undefined && peak >= 1) return "输入已达满幅，请先降低音源音量。";
    }
    if (!valid(s, after)) return "当前范围或步进内没有可用的调整。";
    return { before, after, origin } satisfies Change;
  }
  function proposeSave(name: string) {
    const s = snapshot.value;
    if (!s || !s.outputId) {
      say("当前没有可用的输出设备，无法另存。");
      return;
    }
    const device = deviceName(s);
    try {
      const checked = validatePresetName(storage(), s, name);
      pendingSave.value = {
        name: checked.name,
        outputId: s.outputId,
        channelId: s.channelId,
        sessionId: s.sessionId,
        epoch: s.epoch,
        revision: s.revision,
        device,
      };
      say(`将另存为「${checked.name}」 · 适用设备：${device}。确认后保存，不覆盖内置版或同名副本。`);
    } catch (error) {
      pendingSave.value = undefined;
      say(
        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "本地音效库不可用，未保存。",
      );
    }
  }
  function confirmSave() {
    const proposal = pendingSave.value;
    const s = snapshot.value;
    if (!proposal) return;
    pendingSave.value = undefined;
    if (!s || !sameSaveTarget(proposal, s) || s.emergency || muting.value || stopping.value) {
      say("当前声音或设备已变化，另存建议已失效，请重新确认。");
      return;
    }
    try {
      const saved = saveSoundAs(storage(), s, proposal.name);
      say(`已另存为「${saved.name}」 · 适用设备：${proposal.device}。未覆盖内置版或已有音效。`);
    } catch (error) {
      say(
        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "本地音效库不可用，未保存。",
      );
    }
  }
  function cancelSave() {
    if (!pendingSave.value) return;
    pendingSave.value = undefined;
    say("已取消另存。");
  }
  async function loadOnlineModels() {
    gatewayReady.value = hasGateway();
    if (!gatewayReady.value) {
      onlineNotice.value = "未配置本机在线模型，仅可使用离线规则和待确认预览，不会发起网络请求。";
      return;
    }
    if (onlineLoading.value) return;
    modelsAbort?.abort();
    const active = new AbortController();
    modelsAbort = active;
    onlineLoading.value = true;
    const timer = setTimeout(() => active.abort(), 10000);
    try {
      const list = await listModels(active.signal, transport);
      if (modelsAbort !== active) return;
      onlineChoices.value = list;
      if (!list.length) {
        onlineModel.value = "";
        onlineNotice.value = "未找到可选模型，请先在工作室配置。未发送任何内容。";
      } else {
        if (!list.some((item) => item.id === onlineModel.value)) onlineModel.value = list[0]!.id;
        onlineNotice.value = `已读取 ${list.length} 个本机模型；外发前仍需逐次预览并确认。`;
      }
    } catch {
      if (modelsAbort === active) onlineNotice.value = "读取本机模型列表失败，未发送任何内容。";
    } finally {
      clearTimeout(timer);
      if (modelsAbort === active) {
        modelsAbort = undefined;
        onlineLoading.value = false;
      }
    }
  }
  function onlineDraft(result: { param: string; delta: number }, s: NativeSnapshot): Change | string {
    const ctrl = control(s, caps.value, result.param);
    if (!ctrl.editable) return `当前设备不支持调节${nameOf(result.param)}。`;
    const current = s.params[result.param]!;
    const target = roundStep(Math.min(ctrl.max, Math.max(ctrl.min, current + result.delta)), ctrl.step);
    if (target === current) return "当前范围或步进内没有可用的调整。";
    const before: Patch = { [result.param]: current };
    const after: Patch = { [result.param]: target };
    const origin: Patch = { [result.param]: current };
    const last = history.at(-1);
    if (
      last &&
      Object.hasOwn(last.after, result.param) &&
      last.after[result.param] === current &&
      Object.hasOwn(last.origin, result.param)
    ) {
      const previousDelta = last.after[result.param]! - last.origin[result.param]!;
      const nextDelta = target - current;
      if (previousDelta !== 0 && Math.sign(previousDelta) === Math.sign(nextDelta))
        origin[result.param] = last.origin[result.param]!;
    }
    if (!valid(s, after)) return "当前范围或步进内没有可用的调整。";
    return { before, after, origin } satisfies Change;
  }
  async function sendOnline() {
    gatewayReady.value = hasGateway();
    if (onlineSending.value || waiting.value || preview.value || pendingSave.value || draft.value) return;
    if (!gatewayReady.value) {
      onlineNotice.value = "未配置本机在线模型，未发送任何请求。";
      return;
    }
    const shown = online.value;
    const s = snapshot.value;
    const modelId = onlineModel.value;
    if (!shown || !s || !modelId || !onlineChoices.value.some((item) => item.id === modelId)) {
      onlineNotice.value = "请先生成待确认预览并选择本机在线模型。";
      return;
    }
    const baseSnapshot = onlineBase;
    if (!baseSnapshot || !sameOnlineBase(baseSnapshot, s) || blocked(s)) {
      onlineNotice.value = "当前声音或设备已变化，请重新生成待确认预览。";
      return;
    }
    const now = Date.now();
    const args = Object.freeze({
      goal: shown.goal,
      model: modelId,
      fields: shown.fields,
      session: s.sessionId,
      epoch: s.epoch,
      revision: s.revision,
      outputId: s.outputId,
      channelId: s.channelId,
    });
    const request = Object.freeze(
      createApprovalRequest(
        "live.model",
        args,
        `本机在线模型 · 拟发送 text = ${shown.fields.text} · rmsDb = ${shown.fields.rmsDb} dBFS`,
        now,
        createApprovalToken(),
      ),
    );
    if (!isApprovalActive(request, now)) return;
    const active = new AbortController();
    onlineAbort = active;
    onlineSending.value = true;
    onlineNotice.value = "已批准本次外发，正在等待本机在线模型…";
    const begin = performance.now();
    const wall = now;
    const timer = setTimeout(() => active.abort(), modelTimeout);
    try {
      const result = await suggest(modelId, shown.goal, shown.fields.rmsDb, active.signal, transport);
      if (onlineAbort !== active) return;
      if (active.signal.aborted || performance.now() - begin >= modelTimeout || Date.now() - wall >= modelTimeout)
        throw Error("MODEL_TIMEOUT");
      const latest = snapshot.value;
      if (!latest || !sameOnlineBase(baseSnapshot, latest) || blocked(latest)) {
        onlineNotice.value = "状态已变化，在线建议已丢弃，未应用任何改动。";
        return;
      }
      const change = onlineDraft(result, latest);
      if (typeof change === "string") {
        onlineNotice.value = change;
        say(change);
        return;
      }
      base = latest;
      draft.value = change;
      armDraftExpiry();
      onlineNotice.value = `在线建议（${modelId}）已生成，尚未应用。`;
      say(`在线建议 · ${formatChange(change.before, change.after)}。点击“试听”对比后再决定保留。`);
    } catch {
      if (onlineAbort === active) onlineNotice.value = "在线建议请求失败或超时，已丢弃，音乐和手动调节不受影响。";
    } finally {
      clearTimeout(timer);
      if (onlineAbort === active) {
        onlineAbort = undefined;
        onlineSending.value = false;
      }
    }
  }
  function cancelOnline() {
    if (!onlineAbort) return;
    abortOnline();
    onlineNotice.value = "已取消在线请求，未应用任何改动。";
  }
  function previewOnline(text?: string) {
    const phrase = (text ?? question.value ?? "").trim();
    const s = snapshot.value;
    gatewayReady.value = hasGateway();
    if (onlineAbort) abortOnline();
    if (!s) {
      online.value = undefined;
      onlineBase = undefined;
      say("尚未连接电脑声音，无法生成在线建议预览。");
      return;
    }
    try {
      const result = previewModel(phrase, s, levels() ?? s.levels ?? null);
      online.value = result;
      onlineBase = s;
      onlineNotice.value = "";
      say(`${result.summary} ${result.notice}`);
    } catch (error) {
      online.value = undefined;
      onlineBase = undefined;
      const code = error instanceof Error ? error.message : "";
      if (code === "INVALID_PARAM") say(`在线建议只预告固定短句：${goals.map(([phrase]) => phrase).join("、")}。`);
      else if (code === "NO_SIGNAL") say("无最新输入读数，无法生成在线建议预览。请先播放有声内容。");
      else say("无法生成在线建议预览；离线规则和手动调节不受影响。");
    }
  }

  function ask(text: string) {
    if (busy.value) return;
    const prior = base;
    reconcile();
    if (prior && !base) return;
    question.value = text;
    transcript.value = [...transcript.value.slice(-19), { role: "user", text: text.slice(0, 250) }];
    if (onlineAbort) abortOnline();
    online.value = undefined;
    onlineBase = undefined;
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
    online,
    onlineChoices,
    onlineModel,
    onlineNotice,
    onlineLoading,
    onlineSending,
    gatewayReady,
    loadOnlineModels,
    sendOnline,
    cancelOnline,
    confirmSave,
    cancelSave,
    previewOnline,
  };
}
