import { parseAgentProtocol } from "../../core/agent/protocol";
import { validateToolInput } from "../../core/agent/vnext/catalog";
import { protocolConstraint } from "../../core/agent/vnext/messages";
import { createOfflineAgentConfig } from "../../core/llm/gateway";
import { requestAgentStream } from "../../core/llm/stream-client";
import { AGENT_CONFIG } from "../agent-config";
import { goals, hasGateway, modelTimeout } from "./modelGateway";

const protocol = [
  protocolConstraint("live"),
  "rmsDb 是输入 RMS（dBFS）。variants 只含一到两项 {param,deltaDb}，仅调整许可短句所指参数。输入增益用 input.gainDb，人声用 speech，低音用 bass，高频用 treble。deltaDb 与目标同方向，非零，步长 0.1 dB，最大 ±3 dB。",
].join("\n");

export function parseLiveChat(content: string, text: string) {
  const goal = goals.find(([phrase]) => phrase === text);
  const parsed = parseAgentProtocol(content);
  if (!goal || !parsed.ok || parsed.value.goal) throw Error("INVALID_PARAM");
  const { plan, reply } = parsed.value;
  if (!plan) return { reply, variants: [] };
  const step = plan.steps[0];
  if (
    plan.mode !== "tools" ||
    plan.steps.length !== 1 ||
    step?.tool !== "propose_live" ||
    !validateToolInput(step.tool, step.args, "live").ok
  )
    throw Error("INVALID_PARAM");
  const variants = step.args["variants"] as { param: string; deltaDb: number }[];
  if (variants.some((v) => v.param !== goal[1] || Math.sign(v.deltaDb) !== goal[2])) throw Error("INVALID_PARAM");
  return { reply, variants: variants.map((v) => ({ param: v.param, delta: v.deltaDb })) };
}

export async function requestLiveChat(
  model: string,
  text: string,
  rmsDb: number,
  signal: AbortSignal,
  transport: typeof fetch,
  onDelta: (text: string) => void,
) {
  if (
    !hasGateway() ||
    !goals.some(([phrase]) => phrase === text) ||
    !Number.isInteger(rmsDb * 10) ||
    rmsDb < -120 ||
    rmsDb > 24
  )
    throw Error("INVALID_PARAM");
  const selected = AGENT_CONFIG.enabled && model === AGENT_CONFIG.model;
  const result = await requestAgentStream(
    {
      ...createOfflineAgentConfig(),
      enabled: true,
      model,
      maxRetries: 0,
      ...(selected && AGENT_CONFIG.reasoningEffort ? { reasoningEffort: AGENT_CONFIG.reasoningEffort } : {}),
      timeoutMs: selected ? Math.min(AGENT_CONFIG.timeoutMs, modelTimeout) : modelTimeout,
    },
    [
      { role: "system", content: protocol },
      { role: "user", content: `${JSON.stringify({ text, rmsDb })}\n${protocol}` },
    ],
    {
      signal,
      onDelta,
      fetchImpl: (url, init) =>
        transport(url, {
          ...init,
          credentials: "omit",
          mode: "same-origin",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "origin",
        }),
    },
  );
  return { ...parseLiveChat(result.content, text), fullReply: result.fullReply };
}
