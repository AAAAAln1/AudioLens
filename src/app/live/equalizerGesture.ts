import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import type { nativeClient } from "./nativeClient";
import type { NativeSnapshot } from "./nativeProtocol";
import { control } from "./systemEqualizer";

type Port = Pick<
  ReturnType<typeof nativeClient>,
  "snapshot" | "lastReceipt" | "pending" | "caps" | "stopping" | "muting" | "edit"
>;
type Step = { id: string; start: number; confirmed: NativeSnapshot };

function sameTarget(a: NativeSnapshot, b: NativeSnapshot) {
  return (
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.channelId === b.channelId &&
    a.outputId === b.outputId &&
    a.inputId === b.inputId &&
    a.mode === b.mode
  );
}

export function equalizerGesture(port: Port) {
  const { snapshot, lastReceipt, pending, caps, stopping, muting } = port;
  const position = shallowRef<{ id: string; value: number }>();
  const history = shallowRef<Step>();
  const held = ref(false);
  const interrupted = ref(false);
  let step: Step | undefined;
  let flight: { requestId: string; value: number } | undefined;
  let timer: number | undefined;
  let restoring = false;

  function allowed(s: NativeSnapshot, id: string, value: number) {
    const c = control(s, caps.value, id);
    return (
      !stopping.value &&
      !muting.value &&
      !s.emergency &&
      ["running", "ready"].includes(s.state) &&
      (!id.startsWith("g10.") || s.params.graphic31 === 0) &&
      c.editable &&
      value >= c.min &&
      value <= c.max
    );
  }
  function reset() {
    window.clearTimeout(timer);
    timer = undefined;
    step = flight = position.value = undefined;
    held.value = restoring = false;
  }
  function interrupt() {
    interrupted.value = true;
    reset();
  }
  // 仅在对应事务确实生效后推进修订号。快照越过请求、切换设备或外部编辑都不能作为自己的回执。
  function drain() {
    if (!step || !position.value) return;
    const { id, start, confirmed } = step;
    const s = snapshot.value;
    const target = restoring ? start : position.value.value;
    if (!s || !sameTarget(confirmed, s) || !allowed(s, id, target)) return interrupt();
    if (flight) {
      const r = lastReceipt.value;
      // 展示模式会先回写快照、下一微任务才清空 pending。等同一笔提交结束再核验回执。
      if (pending.value === flight.requestId && (s.revision === confirmed.revision || r?.requestId === flight.requestId))
        return;
      if (
        pending.value ||
        r?.requestId !== flight.requestId ||
        r.epoch !== s.epoch ||
        r.revision !== confirmed.revision + 1 ||
        r.revision !== s.revision ||
        r.effectiveValues[id] === undefined ||
        r.effectiveValues[id] !== s.params[id]
      )
        return interrupt();
      step.confirmed = s;
      const sent = flight.value;
      flight = undefined;
      // 宿主可限幅，已确认的有效值优先，避免反复重发同一个目标。
      if (sent === target) {
        if (restoring && s.params[id] !== start) return interrupt();
        position.value = { id, value: s.params[id]! };
      }
    } else if (pending.value || confirmed.revision !== s.revision || confirmed.params[id] !== s.params[id]) {
      return interrupt();
    }
    if (timer !== undefined) return;
    const value = restoring ? start : position.value.value;
    if (value !== s.params[id]) {
      void port.edit({ [id]: value });
      if (!pending.value) return interrupt();
      flight = { requestId: pending.value, value };
      return;
    }
    if (held.value) return;
    if (step === history.value) history.value = undefined;
    else if (!restoring && start !== value) history.value = step;
    else if (history.value?.confirmed.revision === originRevision) history.value = { ...history.value, confirmed: s };
    reset();
  }
  let originRevision = 0;
  function preview(id: string, value: number) {
    const s = snapshot.value;
    if (!s || !allowed(s, id, value)) return;
    if (!step) {
      if (pending.value) return;
      interrupted.value = false;
      step = { id, start: s.params[id]!, confirmed: s };
      originRevision = s.revision;
      held.value = true;
    }
    if (!held.value || step.id !== id) return;
    position.value = { id, value };
    // 首次输入起算，不因连续输入延后。等待回执时只有一个可覆盖的目标位置。
    if (!flight && timer === undefined)
      timer = window.setTimeout(() => {
        timer = undefined;
        drain();
      }, 16);
  }
  function finish(cancel = false) {
    if (!held.value) return;
    window.clearTimeout(timer);
    timer = undefined;
    held.value = false;
    restoring = cancel;
    drain();
  }
  const canUndo = computed(() => {
    const h = history.value;
    const s = snapshot.value;
    return (
      !!h &&
      !!s &&
      !position.value &&
      !pending.value &&
      sameTarget(h.confirmed, s) &&
      h.confirmed.revision === s.revision &&
      h.confirmed.params[h.id] === s.params[h.id] &&
      allowed(s, h.id, h.start)
    );
  });
  function undo() {
    if (!canUndo.value) return;
    step = history.value!;
    interrupted.value = false;
    restoring = true;
    position.value = { id: step.id, value: step.start };
    drain();
  }
  watch([snapshot, lastReceipt, pending, caps, stopping, muting], () => {
    const s = snapshot.value;
    if (!s || (history.value && !sameTarget(history.value.confirmed, s))) history.value = undefined;
    drain();
  });
  onScopeDispose(reset);
  return { position, held, interrupted, preview, finish, canUndo, undo };
}
