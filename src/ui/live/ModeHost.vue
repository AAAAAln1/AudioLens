<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  shallowRef,
  useId,
  watch,
  type ComponentPublicInstance,
} from "vue";
import Studio from "../../App.vue";
import { nativeAvailable } from "../../app/live/nativeGate";
import { quickAvailable } from "../../app/live/nativeQuick";
import { webPreviewAvailable } from "../../app/live/webPreview";
import { liveText as l } from "../i18n/catalog/live";
import ModeTransition from "./ModeTransition.vue";
import "./mode-host.css";
import {
  detectRecording,
  detectStudioTask,
  inspectLiveGuard,
  mergeTimeline,
  pauseTimeline,
  restoreTimeline,
  stopRecording,
  type MediaTimeline,
  type ModeGuardReasons,
} from "./modeSwitch";
const LiveConsole = defineAsyncComponent(() => import("./LiveConsole.vue"));
const NativeConsole = defineAsyncComponent(() => import("./NativeConsole.vue"));
type GuardDecision = "continue" | "stop-save" | "cancel";
interface GuardIntent extends ModeGuardReasons {
  direction: "to-live" | "to-studio";
  origin: HTMLElement | null;
}
const studio = ref<InstanceType<typeof Studio>>();
const studioPane = ref<HTMLElement | null>(null);
const livePane = ref<ComponentPublicInstance | null>(null);
const nativePane = ref<ComponentPublicInstance | null>(null);
const live = ref(quickAvailable() && !webPreviewAvailable()),
  selecting = ref(live.value),
  loaded = ref(false);
const announcement = ref("");
const guard = shallowRef<GuardIntent | null>(null);
const guardBusy = ref(false);
const guardError = ref("");
const cancelButton = ref<HTMLButtonElement | null>(null);
const guardDialog = ref<HTMLElement | null>(null);
const guardId = useId();
const guardTitleId = `${guardId}-title`;
const guardBodyId = `${guardId}-body`;
let switchToken = 0;
let pendingFocus = 0;
let disposed = false;
let handedOffTitle = "";
let bypassBackGuard = false;
let bypassTimer: number | undefined;
let guardBypass = false;
let resolveGuard: ((decision: GuardDecision) => void) | null = null;
let guardAbort: AbortController | null = null;
const timelines: { studio: MediaTimeline[]; live: MediaTimeline[] } = { studio: [], live: [] };

function syncStudioInert() {
  const pane = studioPane.value;
  if (!pane) return;
  if (live.value || guard.value) pane.setAttribute("inert", "");
  else pane.removeAttribute("inert");
}

watch([live, guard], syncStudioInert, { flush: "post" });

const guardCopy = computed(() => {
  const intent = guard.value;
  if (!intent) return { title: "", body: "" };
  const g = l.switchGuard;
  if (intent.recording && intent.task) return { title: g.titleBoth, body: g.both };
  if (intent.recording) return { title: g.titleRecording, body: g.recording };
  return { title: g.titleTask, body: g.task };
});

function liveRoot(): HTMLElement | null {
  const pane = (selecting.value ? nativePane : livePane).value;
  const element = pane?.$el;
  if (element instanceof HTMLElement) return element;
  if (element instanceof Element && element.parentElement) return element.parentElement;
  // 异步组件首次解析时模板引用可能尚未指向根元素，按唯一控制台根节点回退。
  const selector = selecting.value ? '[data-testid="native-console"]' : '[data-testid="live"]';
  return document.querySelector<HTMLElement>(selector);
}

function focusedElement(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

function restoreFocusLater(origin: HTMLElement | null) {
  void nextTick(() => {
    if (guard.value || !origin?.isConnected) return;
    origin.focus({ preventScroll: true });
  });
}

function markBypass() {
  bypassBackGuard = true;
  if (bypassTimer !== undefined) window.clearTimeout(bypassTimer);
  bypassTimer = window.setTimeout(() => {
    bypassBackGuard = false;
    bypassTimer = undefined;
  }, 5000);
}

function consumeBypass(): boolean {
  const bypass = bypassBackGuard;
  bypassBackGuard = false;
  if (bypassTimer !== undefined) {
    window.clearTimeout(bypassTimer);
    bypassTimer = undefined;
  }
  return bypass;
}

function openGuard(intent: GuardIntent): Promise<GuardDecision> {
  if (guard.value) return Promise.resolve("cancel");
  guard.value = intent;
  guardBusy.value = false;
  guardError.value = "";
  return new Promise((resolve) => {
    resolveGuard = resolve;
    void nextTick(() => {
      if (guard.value === intent) cancelButton.value?.focus({ preventScroll: true });
    });
  });
}

function settleGuard(decision: GuardDecision) {
  const resolve = resolveGuard;
  resolveGuard = null;
  guard.value = null;
  guardBusy.value = false;
  guardError.value = "";
  const abort = guardAbort;
  guardAbort = null;
  abort?.abort();
  resolve?.(decision);
}

function focusLiveIfNeeded(token: number) {
  if (token !== switchToken || !live.value || pendingFocus !== token) return;
  const root = liveRoot();
  if (!root) return;
  pendingFocus = 0;
  if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
}

watch([livePane, nativePane], () => {
  if (pendingFocus) focusLiveIfNeeded(pendingFocus);
});

function enterLive() {
  if (disposed || live.value) return;
  switchToken++;
  const token = switchToken;
  pendingFocus = token;
  timelines.studio = mergeTimeline(timelines.studio, pauseTimeline(studioPane.value));
  studio.value?.pause();
  live.value = true;
  selecting.value = nativeAvailable() || webPreviewAvailable();
  loaded.value = !selecting.value;
  announcement.value = l.modeStatus.live;
  void nextTick(() => {
    if (token !== switchToken || !live.value) return;
    restoreTimeline(timelines.live);
    timelines.live = [];
    focusLiveIfNeeded(token);
  });
}

function switchToStudio() {
  if (disposed) return;
  switchToken++;
  const token = switchToken;
  pendingFocus = 0;
  timelines.live = mergeTimeline(timelines.live, pauseTimeline(liveRoot()));
  live.value = false;
  selecting.value = false;
  announcement.value = l.modeStatus.studio;
  void nextTick(() => {
    if (token !== switchToken || live.value) return;
    restoreTimeline(timelines.studio);
    timelines.studio = [];
    window.dispatchEvent(new Event("resize"));
    const entry = studioPane.value?.querySelector<HTMLElement>('[data-testid="open-live"]');
    if (entry?.isConnected) entry.focus({ preventScroll: true });
  });
}

function openLive() {
  if (live.value) return;
  const reasons: ModeGuardReasons = { recording: false, task: detectStudioTask(studioPane.value, handedOffTitle) };
  if (!reasons.task) {
    enterLive();
    return;
  }
  const origin = focusedElement() ?? studioPane.value?.querySelector<HTMLElement>('[data-testid="open-live"]') ?? null;
  void openGuard({ direction: "to-live", ...reasons, origin }).then((decision) => {
    if (decision === "stop-save" && !live.value) enterLive();
  });
}

function openWeb() {
  switchToken++;
  const token = switchToken;
  pendingFocus = token;
  selecting.value = false;
  loaded.value = true;
  void nextTick(() => focusLiveIfNeeded(token));
}

async function back(file?: File) {
  const target = studio.value;
  if (!target) throw Error(l.studioUnavailable);
  // 替换确认通过 Teleport 显示，导入完成前保留 Live 的选择和错误区域。
  if (file) {
    if (!(await target.importLiveFile(file))) return;
    if (studio.value !== target || disposed) return;
    handedOffTitle = file.name;
    switchToStudio();
    return;
  }
  if (!live.value) return;
  const bypass = consumeBypass();
  if (!bypass && !guardBypass) {
    const reasons = inspectLiveGuard(liveRoot());
    if (reasons.recording || reasons.task) {
      const decision = await openGuard({ direction: "to-studio", ...reasons, origin: focusedElement() });
      if (decision !== "stop-save" || disposed) return;
    }
  }
  if (studio.value !== target || disposed) return;
  switchToStudio();
}

async function guardAction(choice: GuardDecision) {
  const intent = guard.value;
  if (!intent || guardBusy.value) return;
  if (choice !== "stop-save") {
    const origin = intent.origin;
    settleGuard(choice);
    restoreFocusLater(origin);
    return;
  }
  guardBusy.value = true;
  guardError.value = "";
  const controller = new AbortController();
  guardAbort?.abort();
  guardAbort = controller;
  const token = switchToken;
  let saved = true;
  if (intent.direction === "to-studio") {
    const root = liveRoot();
    if (root && detectRecording(root)) saved = await stopRecording(root, controller.signal);
  }
  if (token !== switchToken || controller.signal.aborted || disposed) return;
  if (!saved) {
    guardBusy.value = false;
    guardError.value = l.switchGuard.saveFailed;
    return;
  }
  settleGuard("stop-save");
}

function onGuardKeydown(event: KeyboardEvent) {
  if (!guard.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    if (!guardBusy.value) void guardAction("cancel");
    return;
  }
  if (event.key !== "Tab") return;
  const items = Array.from(guardDialog.value?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? []);
  if (!items.length) return;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const active = document.activeElement;
  const inside = !!guardDialog.value?.contains(active);
  if (event.shiftKey && (active === first || !inside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !inside)) {
    event.preventDefault();
    first.focus();
  }
}

// 点击 Live 的返回按钮时先经过守卫，避免 LiveConsole 先关闭会话后才询问。
async function interceptLeave(event: MouseEvent) {
  if (!live.value) return;
  const target =
    event.target instanceof Element ? event.target.closest<HTMLElement>('[data-testid="live-back"]') : null;
  if (!target) return;
  const root = liveRoot();
  if (!root || !root.contains(target)) return;
  if (guard.value) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (guardBypass) {
    markBypass();
    return;
  }
  const reasons = inspectLiveGuard(root);
  if (!reasons.recording && !reasons.task) {
    markBypass();
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  const decision = await openGuard({ direction: "to-studio", ...reasons, origin: target });
  if (decision !== "stop-save" || !live.value || disposed || !target.isConnected) return;
  guardBypass = true;
  markBypass();
  target.click();
  window.setTimeout(() => {
    guardBypass = false;
  }, 0);
}

provide("openLive", openLive);
onMounted(() => {
  syncStudioInert();
  window.addEventListener("click", interceptLeave, true);
});
onBeforeUnmount(() => {
  disposed = true;
  switchToken++;
  window.removeEventListener("click", interceptLeave, true);
  if (bypassTimer !== undefined) window.clearTimeout(bypassTimer);
  const resolve = resolveGuard;
  resolveGuard = null;
  if (guard.value) {
    guard.value = null;
    guardBusy.value = false;
    guardError.value = "";
  }
  const abort = guardAbort;
  guardAbort = null;
  abort?.abort();
  resolve?.("cancel");
});
</script>
<template>
  <div ref="studioPane" class="mode-shell" :hidden="live">
    <Studio ref="studio" />
  </div>
  <NativeConsole v-if="selecting" ref="nativePane" :handoff="back" @web="openWeb" @back="back()" />
  <LiveConsole v-else-if="loaded" v-show="live" ref="livePane" :visible="live" :back="back" />
  <ModeTransition :live="live" />
  <p class="mode-announce" role="status" aria-live="polite">{{ announcement }}</p>
  <div v-if="guard" class="mode-guard" @keydown="onGuardKeydown">
    <div
      ref="guardDialog"
      class="mode-guard__panel"
      role="alertdialog"
      aria-modal="true"
      :aria-labelledby="guardTitleId"
      :aria-describedby="guardBodyId"
      :aria-busy="guardBusy ? 'true' : 'false'"
    >
      <h2 :id="guardTitleId" class="mode-guard__title">{{ guardCopy.title }}</h2>
      <p :id="guardBodyId" class="mode-guard__body">{{ guardCopy.body }}</p>
      <p v-if="guardBusy" class="mode-guard__status" role="status">{{ l.switchGuard.saving }}</p>
      <p v-if="guardError" class="mode-guard__error" role="alert">{{ guardError }}</p>
      <div class="mode-guard__actions">
        <button type="button" class="mode-guard__primary" :disabled="guardBusy" @click="guardAction('continue')">
          {{ l.switchGuard.continue }}
        </button>
        <button type="button" class="mode-guard__danger" :disabled="guardBusy" @click="guardAction('stop-save')">
          {{ l.switchGuard.stopSave }}
        </button>
        <button
          ref="cancelButton"
          type="button"
          class="mode-guard__cancel"
          :disabled="guardBusy"
          @click="guardAction('cancel')"
        >
          {{ l.switchGuard.cancel }}
        </button>
      </div>
    </div>
  </div>
</template>
