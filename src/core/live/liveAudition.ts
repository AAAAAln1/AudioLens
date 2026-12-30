import { auditionPatch, buildKeptRecord, receiptMatchesFlight, restorePatch } from "./liveAuditionLogic";
import {
  LIVE_PREVIEW_TIMEOUT_MS,
  LIVE_PREVIEW_WARNING_MS,
  type LiveAuditionCandidate,
  type LiveAuditionFlight,
  type LiveAuditionOptions,
  type LiveAuditionPhase,
  type LiveAuditionState,
  type LiveKeptRecord,
  type LiveReceiptLike,
} from "./liveAuditionTypes";
export * from "./liveAuditionTypes";

export function createLiveAudition(options: LiveAuditionOptions) {
  const { port } = options;
  const timeout = options.timeoutMs ?? LIVE_PREVIEW_TIMEOUT_MS;
  const warningMs = options.warningMs ?? Math.min(LIVE_PREVIEW_WARNING_MS, timeout - 10000);
  const initial = port.snapshot();
  if (!initial) throw Error("DEVICE_LOST");
  const base = { ...initial, params: { ...initial.params } };
  const protectedKeys = new Set(options.protectedKeys);
  const baseParams: Record<string, number> = {};
  const liveValues: Record<string, number> = {};
  let candidates: readonly LiveAuditionCandidate[] = [];
  const touchedKeys: string[] = [];
  const owned = new Set<string>();
  let phase: LiveAuditionPhase = "idle";
  let activeId: string | null = null;
  let pendingSwitchId: string | null = null;
  let flight: LiveAuditionFlight | null = null;
  let warning = false;
  let expiresAt: number | null = null;
  let message = "";
  let keptRecord: LiveKeptRecord | null = null;
  let revision = base.revision;
  let closing = false;
  let disposed = false;
  let timer: number | undefined;
  let reminder: number | undefined;
  let deadline = 0;
  let rejectedRestore = false;

  // 微调扩大键集合时仍从最初快照取值，旧候选遗留的键也必须参与差量计算。
  function replaceCandidates(next: readonly LiveAuditionCandidate[]) {
    if (flight || disposed || !["idle", "preview"].includes(phase)) return false;
    if (!next.length || next.length > 2 || new Set(next.map((c) => c.id)).size !== next.length) return false;
    const keys = new Set(next.flatMap((c) => Object.keys(c.patch)));
    for (const key of keys) {
      if (protectedKeys.has(key)) continue;
      if (
        !Number.isFinite(base.params[key]) ||
        next.some((c) => Object.hasOwn(c.patch, key) && !Number.isFinite(c.patch[key]))
      )
        return false;
    }
    for (const key of keys) {
      if (protectedKeys.has(key) || touchedKeys.includes(key)) continue;
      touchedKeys.push(key);
      baseParams[key] = liveValues[key] = base.params[key]!;
    }
    candidates = next.map((c) => ({ ...c, patch: { ...c.patch } }));
    return touchedKeys.length > 0;
  }
  if (!replaceCandidates(options.candidates)) throw Error("INVALID_CANDIDATES");
  function state(): LiveAuditionState {
    return {
      phase,
      candidates,
      baseParams: { ...baseParams },
      touchedKeys: [...touchedKeys],
      liveValues: { ...liveValues },
      activeId,
      pendingSwitchId,
      flight,
      warning,
      expiresAt,
      ownedKeys: [...owned],
      message,
      keptRecord,
    };
  }
  function notify(text: string) {
    message = text;
    options.onState?.(state());
  }
  function clearTimers() {
    if (timer !== undefined) port.clearTimeout(timer);
    if (reminder !== undefined) port.clearTimeout(reminder);
    timer = reminder = undefined;
    expiresAt = null;
    warning = false;
  }
  function fail(text: string, invalid = false) {
    clearTimers();
    const pending = !!flight;
    phase = invalid ? "invalid" : "unknown";
    flight = activeId = pendingSwitchId = null;
    options.onInvalidate?.(text, pending);
    notify(text);
    return false;
  }
  function current() {
    const s = port.snapshot();
    return s && !s.blocked && s.targetKey === base.targetKey && s.epoch === base.epoch ? s : null;
  }
  function unchanged() {
    const s = current();
    return !!s && s.revision === revision && touchedKeys.every((key) => s.params[key] === liveValues[key]);
  }
  function arm() {
    clearTimers();
    expiresAt = port.now() + timeout;
    reminder = port.setTimeout(
      () => {
        warning = true;
        notify("试听将在 10 秒后自动还原，可继续试听或保留。");
      },
      Math.max(0, warningMs),
    );
    timer = port.setTimeout(() => restore(true), timeout);
  }
  function send(
    action: LiveAuditionFlight["action"],
    patch: Record<string, number>,
    candidateId: string | null,
    expired = false,
  ) {
    clearTimers();
    let requestId: string | null;
    try {
      requestId = port.write({ ...patch });
    } catch {
      requestId = null;
    }
    if (!requestId) return fail("写入未确认，状态待核对。");
    flight = { requestId, action, candidateId, sent: patch, priorRevision: revision, expectedRevision: revision + 1 };
    phase = "waiting";
    deadline = port.now() + timeout;
    timer = port.setTimeout(() => fail("等待本机回执超时，状态待核对。"), timeout);
    notify(action === "restore" ? `${expired ? "试听已过期，" : ""}正在还原，等待本机确认…` : "等待本机确认参数…");
    return true;
  }
  function audition(id: string) {
    const target = id === "before" ? { patch: baseParams } : candidates.find((c) => c.id === id);
    const result = (ok: boolean, queued = false, written = false) => ({ ok, queued, written, message });
    if (!target || disposed || closing || !["idle", "waiting", "preview"].includes(phase)) return result(false);
    if (!current()) return result(fail("目标已变化，状态待核对。", true));
    if (flight) {
      pendingSwitchId = id;
      notify("等待本机确认后切到最新选择。");
      return result(true, true);
    }
    if (!unchanged()) return result(fail("检测到外部修改，不会覆盖新的设置。", true));
    if (expiresAt !== null && port.now() >= expiresAt) {
      restore(true);
      return result(false);
    }
    const patch = auditionPatch(touchedKeys, { ...baseParams, ...target.patch }, liveValues);
    if (!Object.keys(patch).length) {
      phase = "preview";
      activeId = id;
      arm();
      notify("有效值没有变化，继续试听。");
      return result(true);
    }
    const ok = send("audition", patch, id);
    return result(ok, false, ok);
  }
  function restored() {
    clearTimers();
    phase = "restored";
    activeId = pendingSwitchId = null;
    const text = "已还原到调前设置。";
    options.onRestore?.(true, text);
    notify(text);
  }
  function restore(expired = false) {
    const result = (ok: boolean) => ({ ok, message });
    if (!["idle", "waiting", "preview"].includes(phase)) return result(false);
    if (flight) {
      closing = true;
      pendingSwitchId = null;
      return result(true);
    }
    const s = current();
    if (!s || !unchanged()) return result(fail("目标或参数已变化，未覆盖外部修改，状态待核对。"));
    closing = true;
    const { patch, conflict } = restorePatch(s, touchedKeys, owned, liveValues, baseParams);
    if (conflict) return result(fail("不能确认参数归属，状态待核对。"));
    if (!Object.keys(patch).length) {
      restored();
      return result(true);
    }
    return result(send("restore", patch, null, expired));
  }
  function reconcile(pendingId: string | null | undefined, receipt: LiveReceiptLike | null | undefined) {
    if (!["idle", "waiting", "preview"].includes(phase)) return;
    const s = current();
    if (!s) {
      fail("目标、设备或控制状态已变化，状态待核对。", !!port.snapshot());
      return;
    }
    if (!flight) {
      if (pendingId || !unchanged()) fail("检测到外部修改，不会覆盖你的修改。", true);
      return;
    }
    const active = flight;
    if (port.now() >= deadline) {
      fail("等待回执超时，状态待核对。");
      return;
    }
    // 轮询可能先于回执，待同一事务释放锁后再接纳或派发下一笔。
    if (pendingId === active.requestId && [revision, revision + 1].includes(s.revision)) return;
    if (
      !pendingId &&
      receipt?.requestId === active.requestId &&
      receipt.status === "rejected" &&
      receipt.epoch === base.epoch &&
      unchanged()
    ) {
      clearTimers();
      flight = pendingSwitchId = null;
      phase = activeId ? "preview" : "idle";
      if (active.action === "restore") {
        rejectedRestore = true;
        const text = "本机未执行还原，状态待核对。";
        options.onRestore?.(false, text);
        notify(text);
      } else if (closing) restore();
      else {
        if (activeId) arm();
        notify("本机未应用本次试听。");
      }
      return;
    }
    if (
      pendingId ||
      !receiptMatchesFlight(active, receipt, s) ||
      touchedKeys.some((key) => !Object.hasOwn(active.sent, key) && s.params[key] !== liveValues[key])
    ) {
      fail("回执缺失或与快照不匹配，状态待核对。");
      return;
    }
    clearTimers();
    flight = null;
    revision = s.revision;
    const keys = Object.keys(active.sent);
    for (const key of keys) {
      liveValues[key] = s.params[key]!;
      if (liveValues[key] === baseParams[key]) owned.delete(key);
      else owned.add(key);
    }
    if (active.action === "restore") {
      if (owned.size) {
        fail("还原值与调前不一致，状态待核对。");
        options.onRestore?.(false, message);
      } else restored();
      return;
    }
    if (active.candidateId === "before" && owned.size) {
      fail("调前值与基线不一致，状态待核对。");
      return;
    }
    phase = "preview";
    activeId = active.candidateId;
    if (closing) {
      restore();
      return;
    }
    const next = pendingSwitchId;
    pendingSwitchId = null;
    if (next && next !== activeId) {
      audition(next);
      return;
    }
    arm();
    notify(keys.some((key) => active.sent[key] !== liveValues[key]) ? "试听中，宿主已限幅。" : "试听中。");
  }
  function extend() {
    if (phase !== "preview" || closing || !unchanged() || expiresAt === null || port.now() >= expiresAt) return false;
    arm();
    notify("继续试听当前有效值。");
    return true;
  }
  function keep() {
    const rejected = () => ({ ok: false, record: null, message });
    if (phase !== "preview" || closing || !activeId || disposed || rejectedRestore) return rejected();
    if (!unchanged()) {
      fail("设备或参数已变化，状态待核对。", true);
      return rejected();
    }
    if (expiresAt === null || port.now() >= expiresAt) {
      restore(true);
      return rejected();
    }
    const record = buildKeptRecord(activeId, touchedKeys, liveValues, baseParams, options.origin, port.now());
    if (!record) return rejected();
    clearTimers();
    phase = "kept";
    keptRecord = record;
    owned.clear();
    options.onKeep?.(record);
    notify("已保留当前设置。");
    return { ok: true, record, message };
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    restore();
  }
  function destroy() {
    disposed = true;
    clearTimers();
    if (flight || phase === "preview") fail("会话结束，状态待核对。");
  }
  notify("");
  return {
    audition,
    reconcile,
    keep,
    restore,
    dispose,
    destroy,
    state,
    replaceCandidates,
    extend,
    isTemporary: () => phase === "waiting" || phase === "preview",
    ownedKeys: () => [...owned],
    sampleTarget: () => ({ targetKey: base.targetKey, epoch: base.epoch, baseRevision: base.revision }),
  };
}
export type LiveAuditionController = ReturnType<typeof createLiveAudition>;
