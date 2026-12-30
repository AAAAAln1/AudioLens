/**
 * 可选真实模型烟测。
 *
 * 仅当 AGENT_SMOKE_URL、AGENT_SMOKE_MODEL、AGENT_SMOKE_API_KEY 都存在时发起真实请求；
 * 通过临时内存模型目录和同源回环网关走与页面一致的「/api/agent」链路。
 * 密钥只从环境变量读取，不打印、不落盘、不写入仓库。
 */
import { createServer } from "node:http";
import { createModelCatalog } from "./agent-models";
import { createAgentGateway } from "./agent-gateway";
import { AGENT_DEFAULTS, requestAgentStream, type AgentGatewayConfig } from "../src/core/llm/gateway";
import { buildAgentMessages, type AgentContextSummary } from "../src/core/agent/llm-bridge";
import { parseAgentProtocol } from "../src/core/agent/protocol";
import { preflightPlan } from "../src/core/agent/plan-preflight";
import { mergeParamStateChecked } from "../src/core/agent/direct";
import { createDefaultState } from "../src/core/params/defaults";
import { PARAM_SCHEMA_MAP } from "../src/core/params/schema/index";
import { isParamAvailable } from "../src/core/params/consumers";
import type { ModelCatalog, ModelDraft } from "../src/core/llm/models";

export interface AgentSmokeOptions {
  readonly endpoint: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  readonly prompt?: string;
}

export interface AgentSmokeReport {
  readonly planMode: string;
  readonly replyLength: number;
  readonly steps: number;
  readonly applied: readonly string[];
  readonly latencyMs: number;
  readonly messages: number;
  readonly upstreamKeys: readonly string[];
}

const upstreamFields = new Set([
  "model",
  "messages",
  "max_tokens",
  "temperature",
  "top_p",
  "top_k",
  "response_format",
  "stream",
  "thinking",
  "reasoning_effort",
]);

function context(): AgentContextSummary {
  return {
    fileName: null,
    audioInfo: "48000 Hz · 2 声道 · 48000 采样",
    summaryCode: null,
    codes: [],
    metrics: {
      lufs: -15.51,
      lra: 0,
      truePeakDbtp: -10.31,
      peakDb: -10.44,
      crestDb: 7.21,
      mudDb: 25,
      harshDb: -19.11,
      hfCutoffHz: 19992.19,
      clippingCount: 0,
      correlation: 1,
      snrDb: 1.65,
      noiseFloorDb: -18.57,
      sibilanceRatio: 0.07,
    },
    activeParams: {},
    selection: null,
  };
}

/**
 * 运行一次烟测；失败抛出简短原因，不包含密钥。
 */
export async function runAgentSmoke(options: AgentSmokeOptions): Promise<AgentSmokeReport> {
  const timeoutMs = options.timeoutMs ?? 90000;
  const captured: Record<string, unknown>[] = [];
  const observeFetch: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") {
      try {
        captured.push(JSON.parse(init.body) as Record<string, unknown>);
      } catch {
        // 交给实际 fetch 校验请求体。
      }
    }
    return fetch(input, init);
  };
  const catalog = await createModelCatalog(null, observeFetch);
  let gateway: ReturnType<typeof createAgentGateway> | undefined;
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    void (async () => {
      try {
        if (path === "/api/agent/models") await catalog.handle(req, res);
        else if (path === "/api/agent" && gateway) await gateway.handle(req, res);
        else res.writeHead(404).end();
      } catch {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("未能取得本机端口");
    const origin = `http://127.0.0.1:${address.port}`;
    gateway = createAgentGateway(origin, catalog.lookup, observeFetch, timeoutMs);
    const post = async (path: string, body: unknown) => {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify(body),
      });
      return { status: response.status, text: await response.text() };
    };
    const draft: ModelDraft = {
      modelId: options.modelId,
      name: "AudioLens smoke",
      url: options.endpoint,
      fullUrl: true,
      jsonMode: true,
      effort: "off",
      maxTokens: 8192,
      temperature: 0,
    };
    const saved = await post("/api/agent/models", { action: "save", draft, key: options.apiKey });
    if (saved.status !== 200) throw new Error(`模型目录拒绝了配置（HTTP ${saved.status}）`);
    if (saved.text.includes(options.apiKey)) throw new Error("模型目录响应回显了 API Key，已停止测试");
    const snapshot = JSON.parse(saved.text) as ModelCatalog;
    const profile = snapshot.models.find((item) => item.modelId === options.modelId && item.url === options.endpoint);
    if (!profile) throw new Error("模型目录没有返回已保存的模型");
    const config: AgentGatewayConfig = {
      schemaVersion: 1,
      enabled: true,
      endpoint: "/api/agent",
      model: profile.id,
      reasoningEffort: "off",
      ...AGENT_DEFAULTS,
      timeoutMs,
    };
    const validKeys = Object.keys(PARAM_SCHEMA_MAP).filter((key) => isParamAvailable(key, "product"));
    const messages = buildAgentMessages(
      context(),
      options.prompt ??
        '把整体响度做到 -14 LUFS。请只返回一个 JSON 对象，不要 Markdown。必须严格按这个结构：{"reply":"说明","goal":{"type":"loudness","target":{"lufs":-14},"tolerance":{"lufs":0.5},"constraints":["no_clipping","no_nan","no_output_over_1","no_regression","param_range"],"measurable":true},"plan":{"mode":"direct","steps":[{"stepId":"s1","tool":"apply_params","args":{"params":{"loudness.targetLufs":-14}},"reason":"原因","requiresApproval":false}]}}。',
      validKeys,
    );
    const clientFetch: typeof fetch = (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const target = new URL(raw, origin);
      if (target.origin !== origin) throw new Error("烟测客户端只能访问同源网关");
      const headers = new Headers(init?.headers);
      headers.set("Origin", origin);
      return fetch(target, { ...init, headers });
    };
    const started = Date.now();
    const completion = await requestAgentStream(config, messages, { fetchImpl: clientFetch });
    const latencyMs = Date.now() - started;
    const upstream = captured[0];
    if (!upstream || captured.length !== 1 || upstream.stream !== true || upstream.model !== options.modelId)
      throw new Error("上游必须只收到一次指定模型的流式请求");
    if (
      Buffer.byteLength(JSON.stringify(upstream.messages)) > 48000 ||
      JSON.stringify(upstream).includes("classroom.wav")
    )
      throw new Error("上游摘要超限或含文件名");
    if (
      messages[0]?.role !== "system" ||
      messages.at(-1)?.role !== "user" ||
      !messages.at(-1)?.content.includes(messages[0].content)
    )
      throw new Error("末条用户消息未复述协议");
    const extra = Object.keys(upstream).filter((key) => !upstreamFields.has(key));
    if (extra.length) throw new Error(`上游请求出现额外字段：${extra.join(",")}`);
    if (!Array.isArray(upstream.messages) || upstream.messages.length !== messages.length)
      throw new Error("上游消息与本地构造不一致");
    for (const [index, message] of (upstream.messages as unknown[]).entries()) {
      const entry = message as Record<string, unknown>;
      if (entry?.role !== messages[index]?.role || entry?.content !== messages[index]?.content)
        throw new Error("上游消息角色或正文不一致");
      if (
        !entry ||
        Object.keys(entry).some((key) => key !== "role" && key !== "content") ||
        typeof entry.content !== "string"
      )
        throw new Error("上游消息只能包含文字 role/content");
    }
    if (JSON.stringify(upstream).includes(options.apiKey)) throw new Error("上游请求体包含 API Key");
    if (JSON.stringify(upstream).match(/data:audio|[A-Za-z0-9+/]{200,}={0,2}/))
      throw new Error("上游请求看起来包含二进制音频内容");
    const parsed = parseAgentProtocol(completion.content);
    if (!parsed.ok) throw new Error(`模型返回不符合 Agent JSON 协议：${parsed.errors.join("；").slice(0, 240)}`);
    if (!parsed.value.plan || parsed.value.plan.steps.length === 0) throw new Error("模型没有返回可执行计划（plan）");
    const checked = preflightPlan(parsed.value.plan.steps, validKeys);
    if (checked.errors.length || checked.unknown.length || !checked.apply.length)
      throw new Error(
        `本地参数预检未通过：${[...checked.errors, ...checked.unknown].join("；").slice(0, 240) || "没有 apply_params"}`,
      );
    const merged = mergeParamStateChecked(createDefaultState(), checked.patch);
    if (merged.rejected.length)
      throw new Error(`本地参数合并被拒绝：${merged.rejected.map((item) => item.key).join(",")}`);
    return {
      planMode: parsed.value.plan.mode,
      replyLength: parsed.value.reply.length,
      steps: parsed.value.plan.steps.length,
      applied: Object.keys(checked.patch),
      latencyMs,
      messages: messages.length,
      upstreamKeys: Object.keys(upstream),
    };
  } finally {
    gateway = undefined;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  const endpoint = process.env.AGENT_SMOKE_URL?.trim() ?? "";
  const modelId = process.env.AGENT_SMOKE_MODEL?.trim() ?? "";
  const apiKey = process.env.AGENT_SMOKE_API_KEY?.trim() ?? "";
  if (!endpoint || !modelId || !apiKey) {
    process.stdout.write(
      "[agent-smoke] SKIP：未配置 AGENT_SMOKE_URL / AGENT_SMOKE_MODEL / AGENT_SMOKE_API_KEY，未发起外部请求。\n",
    );
    return;
  }
  try {
    const report = await runAgentSmoke({ endpoint, modelId, apiKey });
    process.stdout.write(
      `[agent-smoke] PASS：真实模型 ${modelId} · plan=${report.planMode} · ${report.steps} 步 · ` +
        `${report.latencyMs}ms · 仅 ${report.messages} 条文字消息 · 本地预检应用到 ${report.applied.join(",") || "—"}\n`,
    );
  } catch (error) {
    process.stdout.write(`[agent-smoke] FAIL：${error instanceof Error ? error.message : "未知错误"}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("scripts/agent-live-smoke.ts")) void main();
