import { computed, onBeforeUnmount, onMounted, ref, shallowReactive, shallowRef, watch } from "vue";
import { LiveSession } from "../../app/live/session";
import { calibrate } from "../../app/live/output";
import { errorName, type SourceKind } from "../../app/live/sources";
import { diagnose, propose, LiveApproval } from "../../app/live/assistant";
import { errors, type Device } from "../../core/live/protocol";
import { defaults, preset, presetForInput, filters, frequencies, response, type Patch } from "../../core/live/parameters";
import { effectPatch, removeEffectPatch, type EffectId, type EffectLevel } from "../../core/live/webEffects";
import { isWebPreset, presetDifference, presetGoal } from "../../core/live/webListening";
import { soundForRate } from "../../core/live/webSoundBook";
import { WebGesture, type CurveGesture } from "../../app/live/webGesture";
import { triggerBrowserDownload } from "../../app/download";
import type { AgentApprovalRequest } from "../../app/agent-approval";
import type { Take } from "../../core/live/segments";
import { liveText as l } from "../i18n/catalog/live";

export function useLive(back: (file?: File) => Promise<void>, visible: () => boolean) {
  const session = shallowReactive(new LiveSession()),
    busy = ref(false),
    error = ref("");
  const tick = ref(0),
    now = ref(performance.now());
  const devices = ref<Device[]>([]),
    mic = ref(""),
    bus = ref(1),
    free = ref<number | null>(null);
  const path = ref<ReturnType<typeof diagnose>>([]),
    query = ref(""),
    approval = shallowRef<AgentApprovalRequest | null>(null),
    host = new LiveApproval();
  // 手动编辑只改变显示的「自定义」，草稿仍属于上次真正生效的预设和档位。
  const selections = ref(Array.from({ length: 4 }, () => ({ id: "flat", intensity: 1, custom: false, inputOffset: 0 })));
  const binding = computed(() => selections.value[session.selected]!);
  const current = computed(() => (binding.value.custom ? "" : binding.value.id));
  const strength = computed(() => binding.value.intensity);
  type Choice = (typeof selections.value)[number];
  type Transition = { before: Choice; after: Choice; beforeBase: Patch; afterBase: Patch };
  type SceneState = { choices: Choice[]; bases: Patch[]; afterBases: Patch[] };
  const transitions = new WeakMap<object, Transition>();
  const sceneSelections = new WeakMap<object, SceneState>();
  // 单项效果按「预设/手改基线」叠加，移除时只还原该效果拥有的节点。
  const bases = shallowReactive(Array.from({ length: 4 }, () => defaults()));
  async function applyScene(patches: Patch[]) {
    if (busy.value) throw Error("DEVICE_BUSY");
    busy.value = true;
    try {
      const before = selections.value.slice(),
        beforeBases = bases.map((item) => ({ ...item }));
      const edits = patches.map((p, i) => {
        const sections = filters(p, session.rate);
        const peak = Math.max(0, ...frequencies(session.rate).map((f) => response(sections, f, session.rate)));
        if (p.mute || p.bypass || peak + p["input.gainDb"]! <= 0.1) return p;
        const pad = -Math.ceil(peak * 10) / 10;
        if (
          pad < -24 ||
          !window.confirm(
            `${l.channels[i]} · ${l.headroom} +${peak.toFixed(1)} dB · ${l.recommend} ${pad} dB。${l.withPad}？`,
          )
        )
          throw Error("INVALID_PARAM");
        return { ...p, "input.gainDb": pad };
      });
      await session.applyScene(edits);
      for (let i = 0; i < 4; i++) bases[i] = { ...defaults(), ...session.channel(i) };
      sceneSelections.set(session.history.at(-1)!, {
        choices: before,
        bases: beforeBases,
        afterBases: bases.map((item) => ({ ...item })),
      });
      selections.value = before.map((item) => ({ ...item, custom: true, inputOffset: 0 }));
    } finally {
      busy.value = false;
    }
  }
  async function applyCalibration(p: Patch) {
    if (busy.value) throw Error("DEVICE_BUSY");
    busy.value = true;
    try {
      await calibrate(session, p);
    } finally {
      busy.value = false;
    }
  }
  function selectPreset(before: Choice, after: Choice, beforeBase?: Patch, afterBase?: Patch) {
    const change = session.history.at(-1);
    if (after.custom && change?.after["input.gainDb"] !== undefined) after = { ...after, inputOffset: 0 };
    if (change)
      transitions.set(change, {
        before,
        after,
        beforeBase: { ...(beforeBase ?? bases[session.selected]!) },
        afterBase: { ...(afterBase ?? bases[session.selected]!) },
      });
    selections.value[session.selected] = after;
  }
  function movePreset(forward = false) {
    return act(async () => {
      const change = (forward ? session.redo : session.history).at(-1);
      if (!change) return;
      const transition = transitions.get(change);
      await session.undo(forward);
      const scene = sceneSelections.get(change);
      if (scene) {
        selections.value = scene.choices.map((item) => forward ? { ...item, custom: true, inputOffset: 0 } : item);
        const restored = forward ? scene.afterBases : scene.bases;
        for (let i = 0; i < 4; i++) bases[i] = { ...restored[i]! };
        return;
      }
      selections.value[change.index] = transition
        ? transition[forward ? "after" : "before"]
        : { ...selections.value[change.index]!, custom: true };
      if (transition) bases[change.index] = { ...(forward ? transition.afterBase : transition.beforeBase) };
    });
  }
  const takes = shallowRef<Take[]>([]),
    track = ref(5);
  const reading = computed(() =>
    session.current && session.reading?.selected === session.selected && now.value - session.lastRead < 500
      ? session.reading
      : null,
  );
  const media = computed(() => {
    void tick.value;
    const m = session.current?.media;
    return m ? { duration: m.duration, time: m.currentTime, loop: m.loop, paused: m.paused } : null;
  });
  const tap = computed(() => session.saved?.tracks.find((t) => t.tap === track.value));
  function message(e: unknown) {
    const code = errorName(e);
    return errors[code as keyof typeof errors] ?? code;
  }
  async function act(fn: () => Promise<unknown>) {
    if (busy.value) return;
    busy.value = true;
    error.value = "";
    session.error = "";
    try {
      await fn();
    } catch (e) {
      error.value = message(e);
    } finally {
      busy.value = false;
      tick.value++;
    }
  }
  async function refresh() {
    devices.value = await session.listDevices();
    if (navigator.storage?.estimate) {
      const x = await navigator.storage.estimate();
      free.value =
        x.quota !== undefined && x.usage !== undefined ? Math.max(0, Math.floor((x.quota - x.usage) / 1048576)) : null;
    }
  }
  // 预选仅属于当前空通道。接入后仍走原来的安全检查和引擎回执。
  const cue = shallowRef<{ id: string; intensity: number }>();
  watch([() => session.selected, visible], () => {
    cue.value = undefined;
  });
  async function load(kind: SourceKind, file?: File) {
    if (busy.value) return;
    await act(async () => {
      await session.load(kind, file, mic.value);
      path.value = [];
      await refresh();
    });
    if (cue.value && session.current) {
      const { id, intensity } = cue.value;
      cue.value = undefined;
      await listenPreset(id, intensity);
    }
  }
  const liveError = computed(() => error.value || (session.error ? message(Error(session.error)) : ""));
  function monitor() {
    return act(async () => {
      if (session.listening >= 0) await session.monitor(-1);
      else if (window.confirm(l.warning)) await session.monitor(bus.value);
    });
  }
  async function panic() {
    try {
      await session.panic(!session.emergency);
    } catch (e) {
      error.value = message(e);
    }
  }
  function changeFile(e: Event) {
    const field = e.target as HTMLInputElement;
    const f = field.files?.[0];
    field.value = "";
    if (f) void load("file", f);
  }
  async function applyPatch(
    patch: Patch,
    source: string,
    updateBase: boolean,
    channel = session.selected,
  ): Promise<Patch | null> {
    const next = { ...session.params, ...patch },
      bands = filters(next, session.rate);
    const highest = Math.max(0, ...frequencies(session.rate).map((f) => response(bands, f, session.rate)));
    const previous = filters(session.params, session.rate);
    let p = patch;
    if (highest + next["input.gainDb"]! > 0.1 && JSON.stringify(bands) !== JSON.stringify(previous)) {
      const pad = -Math.ceil(highest * 10) / 10;
      if (!window.confirm(`${l.headroom} +${highest.toFixed(1)} dB · ${l.recommend} ${pad} dB。${l.withPad}？`))
        return null;
      p = { ...patch, "input.gainDb": pad };
    }
    const receipt = await session.apply(p, source);
    const applied: Patch = {};
    for (const key of Object.keys(p)) {
      applied[key] = receipt.effectiveValues[key] ?? session.params[key] ?? p[key]!;
    }
    if (updateBase) bases[channel] = { ...bases[channel]!, ...applied };
    return applied;
  }
  function edit(p: Patch) {
    return act(async () => {
      const ch = session.selected,
        before = binding.value,
        beforeBase = { ...bases[ch]! };
      if (await applyPatch(p, "手动", true, ch))
        selectPreset(before, { ...before, custom: true }, beforeBase, { ...bases[ch]! });
    });
  }
  function listenPreset(id: string, intensity: number) {
    return act(async () => {
      if (!id) return;
      const ch = session.selected,
        before = binding.value,
        beforeBase = { ...bases[ch]! };
      if (id === "flat") {
        // 原声对比：只旁路当前声音，保留正在编辑的音效、曲线与参数。
        if (session.params.bypass) return;
        if (await applyPatch({ bypass: 1 }, "原声对比", false, ch))
          selectPreset(before, before, beforeBase, { ...bases[ch]! });
        return;
      }
      // 内置配方按整体响度校准，不套用手动提升单个频段时的预衰减建议。
      const baseline = (session.params["input.gainDb"] ?? 0) - before.inputOffset;
      const patch = presetForInput(preset(id, intensity), baseline);
      const receipt = await session.apply(patch, "听音预设");
      bases[ch] = { ...session.params, ...receipt.effectiveValues };
      const inputOffset = bases[ch]!["input.gainDb"]! - baseline;
      selectPreset(before, { id, intensity, custom: false, inputOffset }, beforeBase, { ...bases[ch]! });
    });
  }
  function setEffect(id: EffectId, level: EffectLevel | 0) {
    return act(async () => {
      const ch = session.selected,
        before = binding.value,
        beforeBase = { ...bases[ch]! },
        base = bases[ch]!;
      const target = level === 0 ? removeEffectPatch(id, base, session.params) : effectPatch(id, level, base);
      const patch: Patch = {};
      for (const [key, value] of Object.entries(target)) if (session.params[key] !== value) patch[key] = value;
      if (!Object.keys(patch).length) return;
      // 效果叠加不写回基线，移除时才能准确回到预设或手改值。
      if (await applyPatch(patch, "单项效果", false, ch))
        selectPreset(before, { ...before, custom: true }, beforeBase, { ...bases[ch]! });
    });
  }
  function applySound(patch: Patch) {
    return act(async () => {
      const ch = session.selected,
        before = binding.value,
        beforeBase = { ...bases[ch]! };
      const safe = soundForRate(patch, session.rate);
      const applied = await applyPatch(safe, "我的音效", false, ch);
      if (!applied) return;
      // 自定义音效以平直参数为参照，重开后仍可逐项开关其中的单项效果。
      bases[ch] = defaults();
      selectPreset(before, { ...before, custom: true }, beforeBase, { ...bases[ch]! });
    });
  }
  function restoreBuiltin() {
    const id = binding.value.id;
    if (id && id !== "flat" && isWebPreset(id)) return listenPreset(id, binding.value.intensity);
    // 重开后从平直起点应用的自定义音效没有原内置预设，还原为内置原声直通的平直参数。
    return act(async () => {
      const ch = session.selected,
        before = binding.value,
        beforeBase = { ...bases[ch]! },
        patch = preset("flat", 1);
      if (Object.keys(patch).every((key) => session.params[key] === patch[key])) {
        bases[ch] = { ...bases[ch]!, ...patch };
        selectPreset(before, { id: "flat", intensity: 1, custom: false, inputOffset: 0 }, beforeBase, { ...bases[ch]! });
        return;
      }
      if (await applyPatch(patch, "还原内置", true, ch))
        selectPreset(before, { id: "flat", intensity: 1, custom: false, inputOffset: 0 }, beforeBase, { ...bases[ch]! });
    });
  }
  function ask(patch?: Patch) {
    return act(async () => {
      approval.value = host.preview(session, patch ?? propose(query.value, session));
    });
  }
  function approve() {
    return act(async () => {
      const request = approval.value;
      approval.value = null;
      if (!request) return;
      const ch = session.selected,
        before = binding.value,
        beforeBase = { ...bases[ch]! };
      await host.execute(session, request);
      const patch = request.args.patch as Patch | undefined;
      if (patch) {
        const nextBase = { ...bases[ch]! };
        for (const key of Object.keys(patch)) nextBase[key] = session.params[key] ?? nextBase[key]!;
        bases[ch] = nextBase;
      }
      selectPreset(before, { ...before, custom: true }, beforeBase, { ...bases[ch]! });
    });
  }
  function reject() {
    approval.value = null;
    host.cancel();
  }
  function scan() {
    return act(async () => {
      const found = await session.list();
      takes.value = found.takes;
      if (found.damaged.length) error.value = `${l.recoverable} · ${found.damaged.length}`;
    });
  }
  const volumes = shallowRef<File[]>([]),
    volume = ref(0);
  let generation = 0;
  function invalidateSelection() {
    generation++;
    volumes.value = [];
    volume.value = 0;
  }
  watch([track, () => session.saved, () => session.dir, visible], invalidateSelection);
  function fileAction(studio = false, rendered?: File) {
    return act(async () => {
      if (!studio) {
        for (const file of await session.files(track.value)) triggerBrowserDownload(file, file.name);
        return;
      }
      if (session.recording !== "off") throw Error(l.stopFirst);
      const request = generation;
      try {
        let file = rendered;
        if (!file) {
          const files = volumes.value.length ? volumes.value : await session.files(track.value);
          if (request !== generation) return;
          if (files.length > 1 && !volumes.value.length) {
            volumes.value = files;
            return;
          }
          file = files[volume.value];
        }
        if (!file) throw Error("INCOMPLETE_SESSION");
        if (!window.confirm(`${l.handoff}\n${file.name}`)) return;
        await session.close();
        if (request === generation) await back(file);
      } catch (e) {
        throw Error(`${l.handoffFailed} ${message(e)}`);
      }
    });
  }
  const selectDirectory = (
    window as Window & { showDirectoryPicker?: (opts: { mode: string }) => Promise<FileSystemDirectoryHandle> }
  ).showDirectoryPicker;
  function pick(exporting: boolean) {
    return act(async () => {
      if (!selectDirectory) throw Error("UNSUPPORTED");
      const dir = await selectDirectory.call(window, { mode: "readwrite" });
      if (exporting) await session.export(await dir.getDirectoryHandle("AudioLens-Live", { create: true }));
      else {
        session.dir = dir;
        session.saved = null;
        takes.value = [];
      }
    });
  }
  function leave() {
    return act(async () => {
      if (!["off", "recoverable"].includes(session.recording)) throw Error(l.stopFirst);
      if (session.mask && !window.confirm(l.leave)) return;
      const request = generation;
      await session.close();
      if (request === generation) await back();
    });
  }
  async function deviceLost() {
    if (!session.graph) return;
    await session.monitor(-1).catch(() => undefined);
    await refresh();
    if (session.output && !devices.value.some((d) => d.id === session.output)) session.error = "DEVICE_LOST";
  }
  function warn(e: BeforeUnloadEvent) {
    if (session.recording !== "off") {
      e.preventDefault();
      e.returnValue = "";
    }
  }
  function close() {
    invalidateSelection();
    void session.close().catch((e) => {
      error.value = message(e);
    });
  }
  const effectBase = computed(() => bases[session.selected]!);
  const builtinId = computed(() => {
    const id = binding.value.id;
    return id && id !== "flat" && isWebPreset(id) ? id : "";
  });
  const presetInfo = computed(() => {
    const { id, intensity, custom } = binding.value;
    if (!id || !isWebPreset(id)) return null;
    return { goal: presetGoal(id), diff: presetDifference(id, intensity), custom };
  });
  const gestureAdjust = ({ start, after }: { start: Patch; after: Patch }): Patch | null => {
    const next = { ...start, ...after },
      bands = filters(next, session.rate);
    const highest = Math.max(0, ...frequencies(session.rate).map((f) => response(bands, f, session.rate)));
    const previous = filters(start, session.rate);
    if (highest + next["input.gainDb"]! > 0.1 && JSON.stringify(bands) !== JSON.stringify(previous)) {
      const pad = -Math.ceil(highest * 10) / 10;
      if (!window.confirm(`${l.headroom} +${highest.toFixed(1)} dB · ${l.recommend} ${pad} dB。${l.withPad}？`))
        return null;
      return { ...after, "input.gainDb": pad };
    }
    return after;
  };
  const gesture = new WebGesture(session, { source: "拖动", adjust: gestureAdjust });
  const curveGesture: CurveGesture = {
    begin: (patch) => gesture.begin(patch),
    preview: (patch) => gesture.preview(patch),
    finish: async (cancel = false) => {
      try {
        const ok = await gesture.finish(cancel);
        if (ok) {
          const before = binding.value;
          selectPreset(before, { ...before, custom: true });
        }
        tick.value++;
        return ok;
      } catch (e) {
        error.value = message(e);
        tick.value++;
        return false;
      }
    },
  };
  let timer = 0;
  onMounted(() => {
    watch(
      visible,
      (active) => {
        clearInterval(timer);
        if (!active) return;
        timer = window.setInterval(() => {
          now.value = performance.now();
          tick.value++;
        }, 150);
        void refresh().catch((e) => {
          error.value = message(e);
        });
      },
      { immediate: true },
    );
    window.addEventListener("beforeunload", warn);
    window.addEventListener("pagehide", close);
    navigator.mediaDevices?.addEventListener("devicechange", deviceLost);
  });
  onBeforeUnmount(() => {
    clearInterval(timer);
    void gesture.finish(true).catch(() => undefined);
    window.removeEventListener("beforeunload", warn);
    window.removeEventListener("pagehide", close);
    navigator.mediaDevices?.removeEventListener("devicechange", deviceLost);
    close();
  });
  return {
    session,
    busy,
    act,
    load,
    media,
    changeFile,
    devices,
    mic,
    bus,
    free,
    refresh,
    reading,
    liveError,
    monitor,
    panic,
    edit,
    binding,
    applyScene,
    applyCalibration,
    movePreset,
    current,
    strength,
    listenPreset,
    cue,
    effectBase,
    builtinId,
    presetInfo,
    setEffect,
    applySound,
    restoreBuiltin,
    curveGesture,
    path,
    check: () => {
      path.value = diagnose(session);
    },
    query,
    approval,
    ask,
    approve,
    reject,
    track,
    tap,
    takes,
    scan,
    fileAction,
    volumes,
    volume,
    pick,
    hasPicker: !!selectDirectory,
    leave,
  };
}
