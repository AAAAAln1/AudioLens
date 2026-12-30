import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { isLiveTemporary, liveTargetKey } from "../../core/live/liveOwnership";
import type { Patch } from "../../core/live/parameters";
import { equalizerGesture } from "./equalizerGesture";
import type { AssistantPort } from "./nativeAssistant";
import { sameTarget } from "./nativeAssistantDrafts";
import type { nativeClient } from "./nativeClient";
import type { NativeSnapshot } from "./nativeProtocol";

export function nativeConsoleSession(client: ReturnType<typeof nativeClient>, pageAudio: boolean) {
  const { snapshot, caps, pending, muting, stopping, lastReceipt } = client;
  const baseline = shallowRef<NativeSnapshot>();
  const uncertain = ref(false);
  let exit: (() => Promise<boolean>) | undefined;
  let manual = 0;
  // 音效库只能看到正式快照。保留时解除冻结，让同一修订进入其原有绑定流程。
  const presetSnapshot = computed(() => {
    const s = snapshot.value;
    const b = baseline.value;
    return s && b && sameTarget(s, b) ? b : s;
  });
  watch(
    snapshot,
    (s, prior) => {
      if (!s || !prior || s.sessionId !== prior.sessionId) {
        baseline.value = undefined;
        uncertain.value = !!s && isLiveTemporary(liveTargetKey(s));
      } else if (!sameTarget(s, prior)) {
        baseline.value = undefined;
        uncertain.value = isLiveTemporary(liveTargetKey(s));
      }
    },
    { immediate: true, flush: "sync" },
  );
  const assistantPort: AssistantPort = {
    snapshot,
    caps,
    pending,
    muting,
    stopping,
    lastReceipt,
    edit: client.edit,
    pageAudio,
    restricted: () => uncertain.value || !!client.recordPending.value || client.status.value !== "authorized",
    temporary(base) {
      baseline.value = base;
    },
    uncertain() {
      const s = snapshot.value;
      uncertain.value = !!s && isLiveTemporary(liveTargetKey(s));
      if (s && !pending.value && client.status.value === "authorized") void client.refresh();
    },
    registerExit(fn) {
      exit = fn;
    },
  };
  function release() {
    return exit?.() ?? Promise.resolve(!baseline.value);
  }
  async function beforeManual() {
    const current = snapshot.value;
    const id = ++manual;
    if (!current || !(await release())) return false;
    await nextTick();
    const s = snapshot.value;
    return (
      id === manual &&
      !!s &&
      sameTarget(s, current) &&
      !s.emergency &&
      !muting.value &&
      !stopping.value &&
      client.editable.value &&
      !uncertain.value
    );
  }
  async function edit(patch: Patch) {
    // 静音、音量保护、旁路和急停不能等待助手。
    if (
      baseline.value &&
      !["mute", "level", "bypass", "input.gainDb"].some((key) => Object.hasOwn(patch, key)) &&
      !(await beforeManual())
    )
      return;
    return client.edit(patch);
  }
  const raw = equalizerGesture({ snapshot, caps, pending, muting, stopping, lastReceipt, edit: client.edit });
  let deferred: { id: string; value: number; finished: boolean } | undefined;
  const gesture = {
    ...raw,
    preview(id: string, value: number) {
      if (deferred) {
        deferred.id = id;
        deferred.value = value;
        return;
      }
      if (!baseline.value || id === "level" || id === "input.gainDb") return raw.preview(id, value);
      const action = { id, value, finished: false };
      deferred = action;
      void beforeManual().then((ok) => {
        if (deferred !== action) return;
        deferred = undefined;
        if (!ok) return;
        raw.preview(action.id, action.value);
        if (action.finished) raw.finish();
      });
    },
    finish(cancel = false) {
      if (!deferred) return raw.finish(cancel);
      if (cancel) deferred = undefined;
      else deferred.finished = true;
    },
  };
  return { assistantPort, presetSnapshot, release, edit, gesture, beforeManual, baseline, uncertain };
}
