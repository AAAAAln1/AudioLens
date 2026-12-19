export const CUSTOM_EFFORTS = {
  off: "默认",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
} as const;
export type ReasoningEffort = keyof typeof CUSTOM_EFFORTS;

export interface ModelDraft {
  url: string;
  fullUrl: boolean;
  modelId: string;
  name: string;
  effort: ReasoningEffort;
  jsonMode: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
}

export interface ModelProfile extends ModelDraft {
  id: string;
  hasKey: boolean;
}

export interface ModelCatalog {
  models: ModelProfile[];
  storage: "windows" | "session";
  presets: Record<string, string>;
}

// 本机配置使用独立 ID，两个服务可以使用完全相同的上游模型名。
export function isCustomModel(model: unknown): model is `custom:${string}` {
  return typeof model === "string" && /^custom:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(model);
}

export function completionUrl(url: string, fullUrl: boolean): string {
  if (fullUrl) return url.trim();
  const base = url.trim().replace(/\/+$/, "");
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

export function isLocalProvider(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

export const MODEL_LIMITS = {
  maxTokens: { min: 1, max: 131072, step: 1 },
  temperature: { min: 0, max: 2, step: 0.01 },
  topP: { min: 0, max: 1, step: 0.01 },
  topK: { min: 1, max: 100, step: 1 },
} as const;

export function isReasoningEffort(effort: unknown): effort is ReasoningEffort {
  return typeof effort === "string" && Object.prototype.hasOwnProperty.call(CUSTOM_EFFORTS, effort);
}

export function supportsEffort(model: string, effort: unknown): effort is ReasoningEffort {
  return model === "" ? effort === "off" : isCustomModel(model) && isReasoningEffort(effort);
}

export function isOpenCodeGoTarget(target: string): boolean {
  try {
    const url = new URL(target);
    return (
      url.protocol === "https:" &&
      url.host === "opencode.ai" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.replace(/\/$/, "") === "/inference/go/openai/v1/chat/completions"
    );
  } catch {
    return false;
  }
}

// 仅依据服务商的实际请求地址和上游 ID 限制档位，同名模型可来自不同服务。
export function allowsEffort(draft: ModelDraft | undefined, effort: unknown): effort is ReasoningEffort {
  if (!isReasoningEffort(effort)) return false;
  if (!draft || !isOpenCodeGoTarget(completionUrl(draft.url, draft.fullUrl))) return true;
  if (draft.modelId === "deepseek-v4.1-flash") return ["off", "low", "high", "max"].includes(effort);
  if (draft.modelId === "deepseek-v4-pro") return ["off", "high", "max"].includes(effort);
  return true;
}
