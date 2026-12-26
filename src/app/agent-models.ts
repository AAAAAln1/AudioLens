import { computed, reactive, ref } from "vue";
import { AGENT_CONFIG, localAgent, resetMissingModel, saveSettings } from "./agent-config";
import {
  allowsEffort,
  isCustomModel,
  type ModelCatalog,
  type ModelDraft,
  type ReasoningEffort,
} from "../core/llm/models";

export const catalog = reactive<ModelCatalog>({ models: [], storage: "session", presets: {} });
export const catalogError = ref("");
export const catalogReady = ref(false);
export const activeId = computed(() =>
  AGENT_CONFIG.enabled && isCustomModel(AGENT_CONFIG.model) ? AGENT_CONFIG.model : "",
);
export const currentModel = computed(() => catalog.models.find(({ id }) => id === activeId.value));
const efforts = new Map<string, ReasoningEffort>();
let revision = 0;
let fetchList: Promise<void> | undefined;

export function defaultEffort(id: string): ReasoningEffort {
  const profile = catalog.models.find((item) => item.id === id);
  const preferred = id === AGENT_CONFIG.model ? AGENT_CONFIG.reasoningEffort : efforts.get(id);
  if (allowsEffort(profile, preferred)) return preferred;
  return profile && allowsEffort(profile, profile.effort) ? profile.effort : "off";
}

export function chooseModel(id: string, effort = defaultEffort(id)) {
  const profile = catalog.models.find((model) => model.id === id);
  if (id !== "" && (!isCustomModel(id) || !profile)) throw new Error("MISSING");
  const previous = AGENT_CONFIG.model;
  const prevEffort = AGENT_CONFIG.reasoningEffort;
  saveSettings({
    ...AGENT_CONFIG,
    enabled: Boolean(id),
    model: id,
    reasoningEffort: profile && allowsEffort(profile, effort) ? effort : "off",
  });
  if (prevEffort && isCustomModel(previous) && previous !== id) efforts.set(previous, prevEffort);
}

async function request(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!localAgent) throw new Error("STATIC");
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const timer = setTimeout(cancel, body.action === "verifySave" ? 75000 : 15000);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const response = await fetch("/api/agent/models", {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw new Error(data?.error === "UPSTREAM" ? `HTTP_${response.status}` : data?.error || "SERVICE");
    }
    return data;
  } catch (error) {
    if (abort.signal.aborted) throw new Error("HTTP_504");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

async function requestCatalog(body: Record<string, unknown>, signal?: AbortSignal): Promise<ModelCatalog> {
  const data = (await request(body, signal)) as ModelCatalog;
  if (!Array.isArray(data?.models)) throw new Error("SERVICE");
  const { models, storage, presets } = data;
  return { models: models.filter(({ id }) => isCustomModel(id)), storage, presets };
}

export async function discoverModels(
  { url, fullUrl }: ModelDraft,
  key: string,
  id: string | undefined,
  signal: AbortSignal,
): Promise<string[]> {
  const data = (await request({ action: "discover", url, fullUrl, key, id }, signal)) as { ids: unknown };
  if (!Array.isArray(data?.ids) || !data.ids.every((item) => typeof item === "string")) throw new Error("NO_LIST");
  return data.ids;
}

function publish(data: ModelCatalog) {
  revision++;
  catalog.models = data.models;
  catalog.storage = data.storage;
  catalog.presets = data.presets;
  catalogReady.value = true;
  catalogError.value = "";
  // 目录删除或临时服务重启后回到离线，避免将用户内容转发给其他模型。
  if (AGENT_CONFIG.enabled && !currentModel.value) {
    try {
      chooseModel("");
    } catch {
      resetMissingModel();
      catalogError.value = "STORAGE";
    }
  } else if (currentModel.value && !allowsEffort(currentModel.value, AGENT_CONFIG.reasoningEffort)) {
    Object.assign(AGENT_CONFIG, { reasoningEffort: defaultEffort(activeId.value) });
  }
}

export function refreshModels() {
  if (!localAgent) return Promise.resolve();
  if (!fetchList) {
    const start = revision;
    fetchList = requestCatalog({ action: "list" })
      .then((data) => {
        if (revision === start) publish(data);
      })
      .catch((error) => {
        if (revision === start) catalogError.value = error instanceof Error ? error.message : "SERVICE";
      })
      .finally(() => {
        fetchList = undefined;
      });
  }
  return fetchList;
}

export async function saveModel(
  draft: ModelDraft,
  key: string,
  id: string | undefined,
  verify: boolean,
  signal: AbortSignal,
) {
  if (id && !isCustomModel(id)) throw new Error("MISSING");
  if (!allowsEffort(draft, draft.effort)) throw new Error("INVALID");
  const data = await requestCatalog({ action: verify ? "verifySave" : "save", draft, key, id }, signal);
  publish(data);
  const savedId = id ?? data.models[data.models.length - 1]?.id;
  if (!savedId || !data.models.some((item) => item.id === savedId)) throw new Error("MISSING");
  efforts.set(savedId, draft.effort);
  if (verify || savedId === activeId.value) {
    try {
      chooseModel(savedId, draft.effort);
    } catch {
      throw new Error("STORAGE");
    }
  }
}

export async function deleteModel(id: string) {
  if (!isCustomModel(id)) throw new Error("MISSING");
  publish(await requestCatalog({ action: "delete", id }));
  efforts.delete(id);
}
