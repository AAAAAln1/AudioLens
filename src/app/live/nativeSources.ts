import { ref, shallowRef } from "vue";
import { errors, type Device } from "../../core/live/protocol";
import type { NativeSnapshot } from "./nativeProtocol";
import { quickAvailable } from "./nativeQuick";
import { webPreviewAvailable, webPreviewDevices } from "./webPreview";

export type NativeRoute =
  | { kind: "monitor"; inputId: string; outputId: string }
  | {
      kind: "loopback";
      inputId: string;
      outputId: string | null;
      micId: string | null;
      micGainDb: number;
      takeover?: true;
    }
  | { kind: "apo"; outputId: string };

export interface NativeDevice extends Device {
  roles: string[];
  reasonCode?: string | null;
  probe?: {
    supported: boolean;
    mix: { rate: number; channels: number; float32: boolean; bits: number };
    currentError?: string | null;
  } | null;
}

function endpoint(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}

export function validRoute(route: NativeRoute) {
  if (!route) return false;
  // 全局 APO 只绑定一个输出端点：不需要输入或麦克风，也不能切到第二试听设备。
  if (route.kind === "apo") return Object.keys(route).length === 2 && endpoint(route.outputId);
  if (!endpoint(route.inputId)) return false;
  const { inputId, outputId } = route;
  if (outputId === inputId || (outputId !== null && !endpoint(outputId))) return false;
  if (route.kind === "monitor") return endpoint(outputId) && Object.keys(route).length === 3;
  const { micId, micGainDb } = route;
  return (
    route.kind === "loopback" &&
    (Object.hasOwn(route, "takeover")
      ? route.takeover === true && outputId !== null && micId === null && Object.keys(route).length === 6
      : Object.keys(route).length === 5) &&
    (micId === null ? micGainDb === 0 : endpoint(micId) && micId !== inputId && micId !== outputId) &&
    Number.isFinite(micGainDb) &&
    Number.isInteger(micGainDb * 2) &&
    micGainDb >= -24 &&
    micGainDb <= 12
  );
}

export function matchesRoute(s: NativeSnapshot, route?: NativeRoute) {
  if (!route) return s.mode === "silence" || s.mode === "playback";
  if (route.kind === "apo") return s.mode === "apo" && s.inputId === null && s.outputId === route.outputId;
  if (s.mode !== route.kind || s.inputId !== route.inputId || s.outputId !== (route.outputId ?? route.inputId))
    return false;
  return (
    route.kind === "monitor" ||
    (s.takeover === route.takeover &&
      s.outputSuppressed === (route.outputId === null) &&
      s.micId === route.micId &&
      s.micGainDb === route.micGainDb)
  );
}

export function canEditRoute(s: NativeSnapshot | undefined, pending: string, stopping: boolean) {
  return (
    !!s &&
    ["ready", "running"].includes(s.state) &&
    !pending &&
    !stopping &&
    !s.emergency &&
    (s.mode !== "apo" || (s.apo?.attached === true && s.apo.emergencyLatched === false))
  );
}

// 接管期间允许宿主切换输出，输入和麦克风配置必须与原路由一致。
export function updateTakeoverRoute(s: NativeSnapshot, route?: NativeRoute): NativeRoute {
  if (
    route?.kind !== "loopback" ||
    route.takeover !== true ||
    s.mode !== "loopback" ||
    s.takeover !== true ||
    s.inputId !== route.inputId ||
    s.micId !== route.micId ||
    s.micGainDb !== route.micGainDb ||
    s.outputSuppressed !== false
  )
    throw Error("REVISION_CONFLICT");
  return { ...route, outputId: s.outputId };
}

export function validSystem(s: NativeSnapshot) {
  if (s.mode !== "loopback")
    return [s.micId, s.micGainDb, s.outputSuppressed, s.takeover].every((v) => v === undefined);
  if (Object.hasOwn(s, "takeover") && (s.takeover !== true || s.outputSuppressed || s.micId !== null)) return false;
  return (
    endpoint(s.inputId) &&
    endpoint(s.outputId) &&
    s.outputSuppressed === (s.inputId === s.outputId) &&
    Number.isSafeInteger(s.periodFrames) &&
    s.periodFrames > 0 &&
    Number.isSafeInteger(s.bufferFrames) &&
    s.bufferFrames >= s.periodFrames &&
    s.micId !== undefined &&
    s.micGainDb !== undefined &&
    validRoute({
      kind: "loopback",
      inputId: s.inputId,
      outputId: s.outputSuppressed ? null : s.outputId,
      micId: s.micId,
      micGainDb: s.micGainDb,
    })
  );
}

function validList(list: unknown): list is NativeDevice[] {
  if (!Array.isArray(list) || list.length > 1024) return false;
  const ids = new Set<string>();
  return list.every((d: NativeDevice) => {
    if (!d || !endpoint(d.id) || ids.has(d.id)) return false;
    ids.add(d.id);
    return (
      typeof d.label === "string" &&
      ["audioinput", "audiooutput"].includes(d.kind) &&
      Array.isArray(d.roles) &&
      d.roles.every((r) => ["multimedia", "console", "communications"].includes(r)) &&
      (!d.probe ||
        (typeof d.probe.supported === "boolean" &&
          Number.isInteger(d.probe.mix?.rate) &&
          Number.isInteger(d.probe.mix?.channels)))
    );
  });
}

// 设备名称只保存在当前页面。授权期间的 /devices 为匿名数据，用同一 ID 关联显示名称。
export function sourceInventory() {
  if (webPreviewAvailable()) {
    return {
      sources: shallowRef<NativeDevice[]>(webPreviewDevices()),
      loading: ref(false),
      sourceError: ref<keyof typeof errors | "NETWORK" | "">(""),
      loadSources: async () => undefined,
      cancelSources: () => undefined,
    };
  }
  const sources = shallowRef<NativeDevice[]>([]);
  const loading = ref(false);
  const sourceError = ref<keyof typeof errors | "NETWORK" | "">("");
  let pending: AbortController | undefined;
  function cancelSources() {
    pending?.abort();
    pending = undefined;
    loading.value = false;
  }
  async function loadSources() {
    if (!quickAvailable() || pending) return;
    const request = new AbortController();
    pending = request;
    loading.value = true;
    sourceError.value = "";
    const timer = window.setTimeout(() => request.abort(), 10000);
    try {
      const response = await fetch(location.origin + "/api/live/v1/sources", {
        method: "POST",
        mode: "same-origin",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: request.signal,
      });
      const data = await response.json();
      if (!response.ok) throw Error(data?.reasonCode);
      if (!validList(data)) throw Error("INVALID_PARAM");
      if (pending === request && !request.signal.aborted) sources.value = data;
    } catch (e) {
      if (pending === request) {
        sources.value = [];
        sourceError.value =
          e instanceof Error && Object.hasOwn(errors, e.message) ? (e.message as keyof typeof errors) : "NETWORK";
      }
    } finally {
      window.clearTimeout(timer);
      if (pending === request) cancelSources();
    }
  }
  return { sources, loading, sourceError, loadSources, cancelSources };
}
