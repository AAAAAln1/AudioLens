import { createOfflineAgentConfig, requestAgentCompletion } from "../../core/llm/gateway";
import { isCustomModel } from "../../core/llm/models";
import { AGENT_CONFIG } from "../agent-config";
import { nativeAvailable } from "./nativeGate";

// 不接受任意文本。只有用户选择的完整短句可以离开本机。
export const goals = [
  ["提高输入增益", "input.gainDb", 1],
  ["降低输入增益", "input.gainDb", -1],
  ["让人声更突出", "speech", 1],
  ["减弱人声突出效果", "speech", -1],
  ["增强低音", "bass", 1],
  ["减弱低音", "bass", -1],
  ["高频亮一点", "treble", 1],
  ["高频柔和一点", "treble", -1],
] as const;

export const modelTimeout = 30000;
export function hasGateway() {
  return nativeAvailable() && !!document.head.querySelector('meta[name="audiolens-local-agent"][content="1"]');
}

export interface ModelChoice {
  id: string;
  label: string;
}

const localOptions = {
  credentials: "omit",
  mode: "same-origin",
  redirect: "error",
  cache: "no-store",
  referrerPolicy: "origin",
} as const;

export async function listModels(signal: AbortSignal, transport: typeof fetch): Promise<ModelChoice[]> {
  if (!hasGateway() || signal.aborted) throw Error("UNSUPPORTED");
  const response = await transport("/api/agent/models", {
    ...localOptions,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "list" }),
    signal,
  });
  if (!response.ok) throw Error("UNSUPPORTED");
  const { models } = await response.json();
  if (!Array.isArray(models) || signal.aborted) throw Error("UNSUPPORTED");
  const seen = new Set<string>();
  return models.map(({ id, name, modelId, url }) => {
    if (!isCustomModel(id) || seen.has(id) || typeof name !== "string" || typeof modelId !== "string")
      throw Error("INVALID_PARAM");
    seen.add(id);
    return { id, label: `${name} · ${modelId} · ${new URL(url).host}` };
  });
}

const instruction =
  '你是主通道调音助手。rmsDb 是输入 RMS（dBFS）。仅返回 JSON {"param":"参数名","deltaDb":数值}。输入增益用 input.gainDb，人声用 speech，低音用 bass，高频用 treble。根据目标和测量选择一个非零相对变化，步长 0.1 dB，最大 ±3 dB。禁止其他字段。';

export async function suggest(model: string, text: string, rmsDb: number, signal: AbortSignal, transport: typeof fetch) {
  if (!hasGateway()) throw Error("INVALID_PARAM");
  return requestSuggestion(model, text, rmsDb, signal, transport);
}

async function requestSuggestion(model: string, text: string, rmsDb: number, signal: AbortSignal, transport: typeof fetch) {
  const goal = goals.find(([sentence]) => sentence === text);
  if (!goal || !Number.isFinite(rmsDb) || !Number.isInteger(rmsDb * 10) || rmsDb < -120 || rmsDb > 24)
    throw Error("INVALID_PARAM");
  // 复用当前模型的思考档位和较短超时。一次确认只允许一次请求，保留实时会话的等待上限。
  const selected = AGENT_CONFIG.enabled && model === AGENT_CONFIG.model;
  const result = await requestAgentCompletion(
    {
      ...createOfflineAgentConfig(),
      enabled: true,
      model,
      ...(selected && AGENT_CONFIG.reasoningEffort ? { reasoningEffort: AGENT_CONFIG.reasoningEffort } : {}),
      maxRetries: 0,
      timeoutMs: selected ? Math.min(AGENT_CONFIG.timeoutMs, modelTimeout) : modelTimeout,
    },
    [
      { role: "system", content: instruction },
      {
        role: "user",
        // 部分上游中转会丢弃 system 消息（2026-12-28 实测），把同一份约束复述到用户消息里。
        content: [
          JSON.stringify({ text: goal[0], rmsDb }),
          '只输出一个 JSON 对象，不要解释、不要提问、不要 Markdown 或代码块，也不要输出这个 JSON 以外的任何文字。格式：{"param":"参数名","deltaDb":数值}。参数名：输入增益用 input.gainDb，人声用 speech，低音用 bass，高频用 treble。deltaDb 为非零的 0.1 整数倍、绝对值不超过 3，符号与目标方向一致。',
        ].join("\n"),
      },
    ],
    { signal, fetchImpl: (url, options) => transport(url, { ...options, ...localOptions }) },
  );
  // 限定为两个唯一的字面字段，防止重复键被 JSON.parse 静默覆盖。
  const body = result.content;
  if (body.length > 128 || (body.match(/:/g) ?? []).length !== 2 || body.includes("\\")) throw Error("INVALID_PARAM");
  const patch = JSON.parse(body);
  const delta: number = patch?.deltaDb;
  if (
    patch?.param !== goal[1] ||
    !Number.isInteger(delta * 10) ||
    typeof delta !== "number" ||
    Math.sign(delta) !== goal[2] ||
    Math.abs(delta) > 3
  )
    throw Error("INVALID_PARAM");
  return { param: goal[1], delta, requestId: result.requestId };
}
