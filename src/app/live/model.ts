import { computed, onScopeDispose, ref, shallowRef, toRaw, watch } from "vue";
import {
  createApprovalRequest,
  createApprovalToken,
  isApprovalActive,
  type AgentApprovalRequest,
} from "../agent-approval";
import { dictionary, type Patch } from "../../core/live/parameters";
import { snapshotObservedAt, transaction, type NativeSnapshot, type Capabilities } from "./nativeProtocol";
import { goals, hasGateway, listModels, modelTimeout, suggest, type ModelChoice } from "./modelGateway";

export interface ModelProps {
  snapshot: NativeSnapshot;
  caps: Capabilities;
  disabled: boolean;
  edit: (patch: Patch) => Promise<void>;
}

// N 每 2 秒轮询完整快照。回执合并对象没有新测量，不能作为复测依据。
export function measure(snapshot: NativeSnapshot) {
  const at = snapshotObservedAt(toRaw(snapshot));
  const age = performance.now() - (at ?? NaN);
  const rows = snapshot.levels;
  if (
    !(age >= 0 && age < 3000) ||
    snapshot.mode !== "monitor" ||
    snapshot.state !== "running" ||
    snapshot.channelId !== "main" ||
    snapshot.emergency ||
    !rows ||
    rows.length !== 3 ||
    !rows.every((row) => row.length === 4 && row.every((v) => Number.isFinite(v) && v >= 0))
  )
    return;
  const rms = (row: number[]) => Math.hypot(row[0]!, row[1]!) / Math.SQRT2;
  const db = (value: number) => Number((20 * Math.log10(value)).toFixed(1));
  const rmsDb = db(rms(rows[0]));
  if (rmsDb < -120 || rmsDb > 24) return;
  return {
    rmsDb,
    outputDb: db(rms(rows[2])),
    frame: snapshot.frame,
    peak: Math.max(...rows.map((r) => Math.max(r[2]!, r[3]!))),
  };
}

export interface LiveModelPreview {
  readonly goal: string;
  readonly param: string;
  readonly sign: 1 | -1;
  readonly fields: { readonly text: string; readonly rmsDb: number };
  readonly summary: string;
  readonly notice: string;
}

/** 读取实时回环/监听的最新电平样本；只读快照，不发起任何请求。 */
export function liveSample(snapshot: NativeSnapshot, levels?: NativeSnapshot["levels"]) {
  if (!snapshot || snapshot.state !== "running" || snapshot.emergency) return;
  const at = snapshotObservedAt(toRaw(snapshot));
  const age = at === undefined ? 0 : performance.now() - at;
  if (!(age >= 0 && age < 3000)) return;
  const rows = levels ?? snapshot.levels;
  if (
    !rows ||
    rows.length !== 3 ||
    !rows.every((row) => Array.isArray(row) && row.length === 4 && row.every((v) => Number.isFinite(v) && v >= 0))
  )
    return;
  const rms = (row: number[]) => Math.hypot(row[0]!, row[1]!) / Math.SQRT2;
  const db = (value: number) => Number((20 * Math.log10(value)).toFixed(1));
  const rmsDb = db(rms(rows[0]!));
  if (!Number.isFinite(rmsDb) || rmsDb < -120 || rmsDb > 24) return;
  return {
    rmsDb,
    outputDb: db(rms(rows[2]!)),
    frame: snapshot.frame,
    peak: Math.max(...rows.map((row) => Math.max(row[2]!, row[3]!))),
  };
}

/**
 * 只生成在线建议的待确认预览文本：声明拟发送字段，不调用网关、不使用凭据。
 */
export function previewModel(
  text: string,
  snapshot: NativeSnapshot,
  levels?: NativeSnapshot["levels"],
): LiveModelPreview {
  const phrase = typeof text === "string" ? text.trim() : "";
  const goal = goals.find(([sentence]) => sentence === phrase);
  if (!goal) throw Error("INVALID_PARAM");
  const sample = liveSample(snapshot, levels);
  if (!sample) throw Error("NO_SIGNAL");
  const fields = Object.freeze({ text: goal[0], rmsDb: sample.rmsDb });
  return Object.freeze({
    goal: goal[0],
    param: goal[1],
    sign: goal[2] as 1 | -1,
    fields,
    summary: `在线建议预览（待确认，未发送） · 拟发送字段：text = ${fields.text} · rmsDb = ${fields.rmsDb} dBFS`,
    notice:
      "仅展示拟发送文本，不发起网络请求、不使用凭据，也不会发送音频、文件路径、设备名称或密钥；断网或超时不影响音乐和手动调节。",
  });
}

type Sample = NonNullable<ReturnType<typeof measure>>;
interface Change {
  param: string;
  before: number;
  after: number;
  revision: number;
  sample: Sample;
  undo: boolean;
}

export function useModel(props: ModelProps, transport: typeof fetch) {
  const choices = shallowRef<ModelChoice[]>([]),
    model = ref(""),
    text = ref("");
  const enabled = computed(() => !!props.snapshot && hasGateway());
  const busy = ref(false),
    status = ref(""),
    call = ref("");
  const sample = shallowRef<Sample>(),
    approval = shallowRef<AgentApprovalRequest>();
  const submitted = shallowRef<Change>(),
    retest = shallowRef<Sample>();
  let controller: AbortController | undefined;
  let started = 0;
  let preview: Change | undefined;
  const context = computed(() => {
    const s = props.snapshot;
    return (
      s &&
      JSON.stringify([s.sessionId, s.channelId, s.epoch, s.inputId, s.outputId, s.rate, s.mode, s.state, s.emergency])
    );
  });
  function cancel() {
    controller?.abort();
    controller = undefined;
    busy.value = false;
    sample.value = approval.value = preview = undefined;
    status.value = "";
  }
  function clear() {
    cancel();
    submitted.value = retest.value = undefined;
    call.value = "";
  }
  onScopeDispose(clear);
  watch(context, clear, { flush: "sync" });
  watch([model, text], cancel, { flush: "sync" });
  watch(
    [() => props.disabled, () => props.snapshot?.revision, () => props.caps],
    () => {
      if (busy.value || sample.value || preview) {
        cancel();
        status.value = "changed";
      }
      const change = submitted.value;
      const s = props.snapshot;
      if (
        change &&
        (!s ||
          s.revision > change.revision + 1 ||
          (s.revision === change.revision + 1 && s.params[change.param] !== change.after))
      )
        clear();
    },
    { flush: "sync" },
  );
  const confirmed = computed(() => {
    const c = submitted.value,
      s = props.snapshot;
    return c && s && s.revision === c.revision + 1 && s.params[c.param] === c.after ? c : undefined;
  });
  function read() {
    if (!enabled.value || props.disabled || !hasGateway()) return;
    return measure(props.snapshot);
  }
  async function load() {
    if (!read() || busy.value) {
      status.value = "missing";
      return;
    }
    model.value = "";
    cancel();
    choices.value = [];
    const active = (controller = new AbortController());
    busy.value = true;
    const timer = setTimeout(() => active.abort(), 10000);
    try {
      const list = await listModels(active.signal, transport);
      if (active !== controller || active.signal.aborted) return;
      choices.value = list;
      if (!list.length) status.value = "empty";
    } catch {
      if (active === controller) status.value = "failed";
    } finally {
      clearTimeout(timer);
      if (active === controller) {
        busy.value = false;
        controller = undefined;
      }
    }
  }
  function prepare() {
    cancel();
    const goal = goals.find(([phrase]) => phrase === text.value);
    const current = read();
    if (!current || !goal || !choices.value.some((c) => c.id === model.value)) {
      status.value = "missing";
      return;
    }
    try {
      transaction(props.snapshot, props.caps, { [goal[1]]: props.snapshot.params[goal[1]]! }, "measure");
      sample.value = current;
      started = performance.now();
    } catch {
      status.value = "invalid";
    }
  }
  function validate(c: Change) {
    const current = read(),
      s = props.snapshot;
    if (!current || s.revision !== c.revision || s.params[c.param] !== c.before || c.before === c.after)
      throw Error("REVISION_CONFLICT");
    // 只用本地峰值收紧正向调整，至少预留 1 dB，不外发峰值。
    if (
      !c.undo &&
      c.after > c.before &&
      Math.max(c.sample.peak, current.peak) * 10 ** ((c.after - c.before + 1) / 20) > 1
    )
      throw Error("OVERLOAD");
    const patch = Object.freeze({ [c.param]: c.after });
    transaction(s, props.caps, patch, "preview");
    return patch;
  }
  function propose(c: Change) {
    const patch = validate(c),
      s = props.snapshot;
    const args = Object.freeze({
      patch,
      channel: s.channelId,
      session: s.sessionId,
      epoch: s.epoch,
      revision: s.revision,
      undo: c.undo,
    });
    const summary = `main · ${dictionary.get(c.param)!.name} ${c.before} → ${c.after} dB`;
    approval.value = Object.freeze(
      createApprovalRequest("live.adjust", args, summary, Date.now(), createApprovalToken()),
    );
    preview = c;
    started = performance.now();
  }
  async function send() {
    const frozen = sample.value;
    if (!frozen || busy.value || approval.value) return;
    if (!read() || performance.now() - started >= modelTimeout) {
      cancel();
      status.value = "changed";
      return;
    }
    const active = (controller = new AbortController());
    busy.value = true;
    const s = props.snapshot,
      begin = performance.now(),
      wall = Date.now();
    const late = () => performance.now() - begin >= modelTimeout || Date.now() - wall >= modelTimeout;
    const timer = setTimeout(() => active.abort(), modelTimeout);
    const label = choices.value.find((c) => c.id === model.value)!.label;
    call.value = label;
    try {
      const result = await suggest(model.value, text.value, frozen.rmsDb, active.signal, transport);
      if (controller !== active) return;
      if (active.signal.aborted || late()) throw Error("MODEL_TIMEOUT");
      call.value = `${label} · ${result.requestId}`;
      const before = s.params[result.param]!;
      propose({
        param: result.param,
        before,
        after: Number((before + result.delta).toFixed(1)),
        revision: s.revision,
        sample: frozen,
        undo: false,
      });
    } catch {
      if (controller === active) {
        sample.value = undefined;
        status.value = active.signal.aborted || late() ? "timeout" : "failed";
      }
    } finally {
      clearTimeout(timer);
      if (controller === active) {
        controller = undefined;
        busy.value = false;
      }
    }
  }
  async function approve(request: AgentApprovalRequest) {
    const c = preview,
      token = approval.value;
    cancel();
    const now = Date.now();
    if (
      !c ||
      !token ||
      token !== request ||
      !isApprovalActive(token, now) ||
      now >= token.expiresAt ||
      now < Date.parse(token.requestedAt) ||
      performance.now() - started >= token.expiresAt - Date.parse(token.requestedAt)
    ) {
      status.value = "changed";
      return;
    }
    try {
      const patch = validate(c);
      submitted.value = c;
      retest.value = undefined;
      await props.edit(patch);
    } catch {
      if (submitted.value === c) submitted.value = undefined;
      status.value = "changed";
    }
  }
  function check() {
    const current = read(),
      c = confirmed.value;
    if (!current || !c || BigInt(current.frame) <= BigInt(c.sample.frame)) {
      status.value = "missing";
      return;
    }
    status.value = "";
    retest.value = current;
  }
  function undo() {
    const c = confirmed.value,
      current = read();
    if (!current || !c || c.undo || busy.value) {
      status.value = "missing";
      return;
    }
    cancel();
    try {
      propose({ ...c, before: c.after, after: c.before, revision: c.revision + 1, sample: current, undo: true });
    } catch {
      status.value = "changed";
    }
  }
  return {
    enabled,
    choices,
    model,
    text,
    busy,
    status,
    call,
    sample,
    approval,
    submitted,
    confirmed,
    retest,
    load,
    prepare,
    send,
    approve,
    check,
    undo,
    cancel,
  };
}
