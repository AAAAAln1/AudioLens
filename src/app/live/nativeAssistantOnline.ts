import { ref, shallowRef, type Ref } from "vue";
import { requestLiveChat } from "./nativeChat";
import { createApprovalRequest, createApprovalToken, isApprovalActive } from "../agent-approval";
import { previewModel, type LiveModelPreview } from "./model";
import { goals, hasGateway, listModels, modelTimeout, suggest, type ModelChoice } from "./modelGateway";
import type { AssistantPort, NativeAssistantOptions } from "./nativeAssistant";
import { formatChange, sameTarget, type assistantDrafts, type Change } from "./nativeAssistantDrafts";
import type { NativeSnapshot } from "./nativeProtocol";

interface OnlineContext {
  snapshot: AssistantPort["snapshot"];
  levels: () => NativeSnapshot["levels"];
  question: Ref<string>;
  options: NativeAssistantOptions;
  blocked: (s: NativeSnapshot) => string;
  unavailable: () => boolean;
  onlineDraft: ReturnType<typeof assistantDrafts>["onlineDraft"];
  capability: () => string;
  setDraft: (s: NativeSnapshot, changes: Change[]) => void;
  say: (text: string) => void;
}

export function assistantOnline({
  snapshot,
  levels,
  question,
  options,
  blocked,
  unavailable,
  onlineDraft,
  setDraft,
  capability,
  say,
}: OnlineContext) {
  let version = "";
  let chat = false;
  let consumed = false;
  let expires = 0;
  const online = shallowRef<LiveModelPreview>();
  const onlineChoices = shallowRef<ModelChoice[]>([]);
  const onlineModel = ref("");
  const onlineNotice = ref("");
  const onlineLoading = ref(false);
  const onlineSending = ref(false);
  const gatewayReady = ref(hasGateway());
  let onlineBase: NativeSnapshot | undefined;
  let onlineAbort: AbortController | undefined;
  let modelsAbort: AbortController | undefined;
  const transport: typeof fetch = options.transport ?? ((url, init) => fetch(url, init));

  function abortOnline() {
    const active = onlineAbort;
    onlineAbort = undefined;
    active?.abort();
    onlineSending.value = false;
  }
  function sameOnlineBase(a: NativeSnapshot, b: NativeSnapshot) {
    return version === capability() && sameTarget(a, b) && a.revision === b.revision;
  }
  function clearOnline() {
    online.value = undefined;
    onlineBase = undefined;
  }
  function reconcileOnline(current: NativeSnapshot | undefined) {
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
  }
  function disposeOnline() {
    abortOnline();
    modelsAbort?.abort();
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
  async function sendOnline() {
    gatewayReady.value = hasGateway();
    if (consumed || onlineSending.value || unavailable()) return;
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
    if (!baseSnapshot || !sameOnlineBase(baseSnapshot, s) || blocked(s) || Date.now() >= expires) {
      clearOnline();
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
    consumed = true;
    let partial = "";
    const active = new AbortController();
    onlineAbort = active;
    onlineSending.value = true;
    onlineNotice.value = "已批准本次外发，正在等待本机在线模型…";
    const begin = performance.now();
    const wall = now;
    const timer = setTimeout(() => active.abort(), modelTimeout);
    try {
      const result = chat
        ? await requestLiveChat(modelId, shown.goal, shown.fields.rmsDb, active.signal, transport, (delta) => {
            if (onlineAbort !== active || active.signal.aborted) return;
            partial = (partial + delta).slice(0, 4000);
            onlineNotice.value = `模型解释草稿 · 未执行 · ${partial}`;
          })
        : {
            variants: [await suggest(modelId, shown.goal, shown.fields.rmsDb, active.signal, transport)],
            reply: "",
            fullReply: false,
          };
      if (onlineAbort !== active) return;
      if (active.signal.aborted || performance.now() - begin >= modelTimeout || Date.now() - wall >= modelTimeout)
        throw Error("MODEL_TIMEOUT");
      const latest = snapshot.value;
      if (
        !latest ||
        unavailable() ||
        onlineModel.value !== modelId ||
        !sameOnlineBase(baseSnapshot, latest) ||
        blocked(latest)
      ) {
        onlineNotice.value = "状态已变化，在线建议已丢弃，未应用任何改动。";
        return;
      }
      const changes: Change[] = [];
      for (const variant of result.variants) {
        const change = onlineDraft(variant, latest);
        if (typeof change === "string") {
          onlineNotice.value = change;
          say(change);
          return;
        }
        if (chat && Math.abs(change.after[variant.param]! - change.before[variant.param]! - variant.delta) > 1e-8)
          throw Error("INVALID_PARAM");
        changes.push(change);
      }
      if (result.reply) say(`${result.fullReply ? "完整回复" : "模型解释"} · ${result.reply}（尚未执行）`);
      onlineNotice.value = "在线回复已收到，尚未应用。";
      if (!changes.length) return;
      setDraft(latest, changes);
      say(
        `在线建议 · ${changes.map((c) => formatChange(c.before, c.after)).join(" / ")}。点击“试听”对比后再决定保留。`,
      );
    } catch {
      if (onlineAbort === active)
        onlineNotice.value = partial
          ? "回复中断 · 未执行，请重新预览授权。"
          : "在线建议请求失败或超时，已丢弃，请重新预览授权或继续离线调节。";
    } finally {
      clearTimeout(timer);
      if (onlineAbort === active) {
        onlineAbort = undefined;
        onlineSending.value = false;
        clearOnline();
      }
    }
  }
  function cancelOnline() {
    clearOnline();
    if (!onlineAbort) return;
    abortOnline();
    onlineNotice.value = "已取消在线请求，未应用任何改动。";
  }
  function previewOnline(text?: string, asChat = false) {
    version = capability();
    expires = Date.now() + 60000;
    consumed = false;
    chat = asChat;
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

  return {
    abortOnline,
    clearOnline,
    reconcileOnline,
    disposeOnline,
    previewOnline,
    api: {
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
    },
  };
}
