import { computed, ref, shallowRef } from "vue";
import { diagnose, LiveApproval, webProposals } from "../../app/live/assistant";
import type { LiveSession } from "../../app/live/session";
import { createLiveAudition, type LiveAuditionController, type LiveAuditionState } from "../../core/live/liveAudition";
import { checked, dictionary, type Patch } from "../../core/live/parameters";
import { errors, type Receipt } from "../../core/live/protocol";
import { liveText } from "../i18n/catalog/live";

const ui = liveText.webTrial;
export function webTarget(s: LiveSession) {
  const { sessionId, epoch, revision, params } = s.getSnapshot();
  const blocked =
    !s.current ||
    !s.graph ||
    s.state !== "running" ||
    s.recording !== "off" ||
    s.emergency ||
    !!params.mute ||
    !!params.bypass ||
    s.error === "DEVICE_LOST";
  return {
    targetKey: JSON.stringify([sessionId, s.selected, s.output, s.rate, s.mask, s.listening]),
    epoch,
    revision,
    params,
    blocked,
  };
}

type Card = {
  patches: readonly Patch[];
  labels?: readonly string[];
  base: Patch;
  origin?: Patch | undefined;
  online: boolean;
  deadline: number;
};
export function useWebAudition(s: LiveSession, kept: (patch: Patch) => void) {
  const card = shallowRef<Card>();
  const state = shallowRef<LiveAuditionState>();
  const note = ref("");
  const query = ref("");
  const rejected = ref(false);
  const transcript = ref<{ id: number; role: "user" | "agent"; text: string }[]>([]);
  let sequence = 0;
  function append(role: "user" | "agent", text: string) {
    transcript.value.push({ id: ++sequence, role, text });
    if (transcript.value.length > 100) transcript.value.shift();
  }
  function reply(text: string, error = false) {
    rejected.value = error;
    note.value = text;
    append("agent", text);
  }
  const closing = ref(false);
  const uncertain = ref(false);
  const temporary = computed(() => state.value?.phase === "waiting" || state.value?.phase === "preview");
  const origins = new WeakMap<object, Patch>();
  let engine: LiveAuditionController | undefined;
  let activeCard: Card | undefined;
  let lastFrame = "";
  let previousId: string | null = null;
  let revision = 0;
  let unsubscribe: (() => void) | undefined;
  let finish: ((ok: boolean) => void) | undefined;
  let exiting: Promise<boolean> | undefined;
  const labels = computed(
    () =>
      card.value?.labels ??
      card.value?.patches.map((patch) =>
        Object.entries(patch)
          .map(([key, value]) => {
            const spec = dictionary.get(key)!;
            return `${spec.name} ${card.value!.base[key]} → ${value} ${spec.unit}`;
          })
          .join(" · "),
      ) ??
      [],
  );

  function reset() {
    unsubscribe?.();
    engine?.destroy();
    engine = undefined;
    activeCard = undefined;
    card.value = undefined;
    state.value = undefined;
    previousId = null;
  }
  function invalidate() {
    if (temporary.value) uncertain.value = true;
    reset();
    reply(uncertain.value ? ui.unknown : errors.APPROVAL_REQUIRED, true);
    finish?.(false);
  }
  function confirmSnapshot() {
    if (uncertain.value && !webTarget(s).blocked && !temporary.value && !s.transactionPending) {
      uncertain.value = false;
      note.value = "";
    }
  }
  function begin(plan: Card) {
    reset();
    const target = webTarget(s),
      source = s.current,
      graph = s.graph;
    if (target.blocked) throw Error("APPROVAL_REQUIRED");
    revision = target.revision;
    activeCard = plan;
    card.value = plan;
    const valid = () => {
      const snap = webTarget(s);
      return (
        !snap.blocked &&
        s.current === source &&
        s.graph === graph &&
        snap.epoch === target.epoch &&
        snap.targetKey === target.targetKey
      );
    };
    function settle(id: string, receipt?: Receipt) {
      const flight = engine?.state().flight;
      if (!flight || flight.requestId !== id) return;
      if (
        !valid() ||
        !receipt ||
        receipt.status !== "applied" ||
        receipt.requestId !== id ||
        receipt.epoch !== target.epoch ||
        receipt.revision !== flight.expectedRevision
      )
        return invalidate();
      revision = receipt.revision;
      lastFrame = receipt.appliedFrame;
      engine?.reconcile(null, receipt);
    }
    engine = createLiveAudition({
      candidates: plan.patches.map((patch, i) => ({ id: String(i + 1), patch })),
      ...(plan.origin ? { origin: plan.origin } : {}),
      port: {
        snapshot: () => (valid() ? webTarget(s) : null),
        now: Date.now,
        setTimeout: (callback, ms) => window.setTimeout(callback, ms),
        clearTimeout: (id) => window.clearTimeout(id),
        write(patch) {
          const approval = new LiveApproval();
          try {
            const request = approval.preview(s, patch);
            const id = `trial-${crypto.randomUUID()}`;
            // 先让状态机登记在途归属，再启动可能同步通知快照的事务。
            void Promise.resolve()
              .then(() => {
                if (engine?.state().flight?.requestId !== id || !valid()) throw Error("APPROVAL_REQUIRED");
                return approval.execute(s, request, Date.now(), id);
              })
              .then((receipt) => settle(id, receipt))
              .catch(() => settle(id))
              .finally(() => approval.cancel());
            return id;
          } catch {
            approval.cancel();
            return null;
          }
        },
      },
      onKeep(record) {
        s.recordGesture(record.before, record.after, lastFrame, plan.online ? ui.onlineHistory : ui.history);
        origins.set(s.history.at(-1)!, record.origin);
        kept(record.after);
      },
      onState(next) {
        if (next.phase === "unknown" || next.phase === "invalid") return invalidate();
        if (next.activeId && next.activeId !== state.value?.activeId) previousId = state.value?.activeId ?? null;
        state.value = next;
        if (next.phase === "restored" || next.phase === "kept") {
          reply(next.phase === "restored" ? ui.restored : ui.kept);
          reset();
          finish?.(true);
        }
      },
    });
    unsubscribe = s.subscribe((snap) => {
      const flight = engine?.state().flight;
      // 同步 watcher 可能先于 Promise 收到本次 revision，仍须等原始回执。
      if (!valid() || (snap.revision !== revision && snap.revision !== flight?.expectedRevision)) invalidate();
    });
  }
  function restore(): Promise<boolean> {
    if (exiting) return exiting;
    if (!engine || !temporary.value) {
      reset();
      return Promise.resolve(true);
    }
    closing.value = true;
    const controller = engine;
    exiting = new Promise<boolean>((resolve) => {
      finish = resolve;
    }).finally(() => {
      finish = undefined;
      exiting = undefined;
      closing.value = false;
    });
    // 先等同步通知对应的回执，避免把自己的 revision 误判为外部修改。
    if (controller.state().flight && s.getSnapshot().revision !== revision)
      queueMicrotask(() => {
        if (engine === controller && controller.state().flight) controller.dispose();
        else if (engine === controller) controller.restore();
      });
    else controller.restore();
    return exiting;
  }
  function present(patches: readonly Patch[], online = false, origin?: Patch, displayLabels?: readonly string[]) {
    if (uncertain.value || webTarget(s).blocked || closing.value || state.value?.flight)
      throw Error("APPROVAL_REQUIRED");
    const base = activeCard?.base ?? { ...s.params };
    const clean = patches
      .map((patch) => {
        const values = checked({ ...patch }, s.rate);
        if (Object.keys(values).some((k) => ["mute", "bypass", "level"].includes(k))) throw Error("APPROVAL_REQUIRED");
        const approval = new LiveApproval();
        approval.preview(s, values);
        approval.cancel();
        return values;
      })
      .filter((p) => Object.keys(p).some((key) => p[key] !== base[key]));
    if (!clean.length) throw Error(ui.noChange);
    const plan = {
      patches: clean,
      base,
      online,
      origin,
      deadline: Date.now() + 60000,
      ...(displayLabels?.length === clean.length ? { labels: displayLabels } : {}),
    };
    note.value = "";
    rejected.value = false;
    if (temporary.value) card.value = plan;
    else begin(plan);
    const options = labels.value.map((label, i) => `${i + 1} · ${label}`).join("\n");
    append("agent", online ? `${ui.onlineSource}\n${options}` : options);
  }
  function report(e: unknown) {
    const code = e instanceof Error ? e.message : "INVALID_PARAM";
    reply((code === "APPROVAL_REQUIRED" ? ui.denied : "") + (errors[code as keyof typeof errors] ?? code), true);
  }
  function discard() {
    if (!temporary.value) reply(ui.discarded);
    return restore();
  }
  async function clear() {
    // 先确认临时参数已还原，清空会话不能绕过快照核对或删除调音历史。
    if (!(await restore()) || uncertain.value) return false;
    transcript.value = [];
    query.value = note.value = "";
    rejected.value = false;
    return true;
  }
  function extend() {
    if (!closing.value && engine?.state().warning) engine.extend();
  }
  async function play(id: string) {
    const plan = card.value;
    if (!plan || closing.value) return;
    if (Date.now() >= (state.value?.expiresAt ?? plan.deadline)) {
      await restore();
      return;
    }
    try {
      if (id === "0" || plan !== activeCard) {
        if (!(await restore())) return;
        begin({ ...plan, deadline: Date.now() + 60000 });
        if (id === "0") return;
      }
      note.value = "";
      engine?.audition(id);
    } catch (e) {
      report(e);
    }
  }
  function keep() {
    if (closing.value || !engine || activeCard !== card.value) return;
    const snap = webTarget(s),
      current = engine.state();
    if (current.phase !== "preview") return;
    if (Date.now() >= (current.expiresAt ?? 0)) {
      void restore();
      return;
    }
    if (
      snap.blocked ||
      snap.revision !== revision ||
      current.touchedKeys.some((k) => snap.params[k] !== current.liveValues[k])
    )
      return invalidate();
    engine.reconcile(null, null);
    engine?.keep();
  }
  function ask(patch?: Patch) {
    rejected.value = false;
    const text = query.value.trim();
    try {
      append("user", patch ? liveText.trialResult : text);
      if (patch) return present([patch]);
      if (/为什么|怎么回事|没听出|没区别|没变化|没声音|原因|为何|[?？]$/.test(text)) {
        if (!temporary.value) reset();
        reply(
          [s.params.bypass ? ui.bypass : "", ...diagnose(s).map((row) => row.evidence)].filter(Boolean).join(" · "),
        );
        return;
      }
      if (/^(都不喜欢|还原|撤回|取消|清空)$/.test(text)) {
        void discard();
        return;
      }
      if (/上一版/.test(text) && previousId && activeCard) {
        const prior = activeCard.patches[Number(previousId) - 1]!;
        if (/低音|低频/.test(text) && "bass" in prior) throw Error("APPROVAL_REQUIRED");
        return present([prior]);
      }
      const last = s.history.at(-1);
      const origin = temporary.value
        ? (activeCard?.origin ?? state.value?.baseParams)
        : last && last.index === s.selected && Object.keys(last.after).every((k) => last.after[k] === s.params[k])
          ? origins.get(last)
          : undefined;
      const result = webProposals(text, s, origin);
      present(result.patches, false, result.origin, result.labels);
      if (result.message) reply(result.message);
    } catch (e) {
      if (!temporary.value) reset();
      report(e);
    }
  }
  return {
    transcript,
    clear,
    extend,
    discard,
    query,
    card,
    state,
    note,
    rejected,
    labels,
    temporary,
    uncertain,
    confirmSnapshot,
    closing,
    ask,
    present,
    play,
    keep,
    restore,
    invalidate,
    canKeep: computed(
      () =>
        !!state.value?.ownedKeys.length &&
        state.value.phase === "preview" &&
        activeCard === card.value &&
        !closing.value,
    ),
  };
}
