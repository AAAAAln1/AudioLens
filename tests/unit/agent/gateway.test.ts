import { describe, expect, it, vi } from "vitest";
import {
  AGENT_CONFIG_LIMITS,
  AGENT_DEFAULTS,
  createOfflineAgentConfig,
  isSameOriginEndpoint,
  requestAgentCompletion,
  validateAgentConfig,
  type AgentGatewayConfig,
} from "../../../src/core/llm/gateway";
import * as limits from "../../../src/core/llm/limits";
import { createLlmTelemetry, estimateTokens } from "../../../src/core/llm/telemetry";

/**
 * 构造合法配置。
 *
 * @param overrides 覆盖
 * @returns 配置
 */
function config(overrides: Partial<AgentGatewayConfig> = {}): AgentGatewayConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    endpoint: "/api/agent",
    model: "custom:12345678-1234-4567-8abc-123456789abc",
    ...AGENT_DEFAULTS,
    ...overrides,
  };
}

/**
 * 构造 Chat Completion 响应。
 *
 * @param content 内容
 * @param status 状态
 * @returns Response
 */
function completion(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Agent Gateway 配置", () => {
  it("合法配置通过且不接受 Key 字段", () => {
    const raw = config();
    const result = validateAgentConfig(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.endpoint).toBe("/api/agent");
    }
    const withKey = validateAgentConfig({ ...raw, apiKey: "sk-secret" });
    expect(withKey.ok).toBe(false);
    if (!withKey.ok) {
      expect(withKey.errors.join(" ")).toContain("apiKey");
    }
  });

  it("重导出共享配置，离线空模型可通过校验", () => {
    expect(AGENT_DEFAULTS).toBe(limits.AGENT_DEFAULTS);
    expect(AGENT_CONFIG_LIMITS).toBe(limits.AGENT_CONFIG_LIMITS);
    const offline = createOfflineAgentConfig();
    expect(offline).toMatchObject({ ...AGENT_DEFAULTS, model: "", enabled: false });
    expect(validateAgentConfig(offline)).toEqual({ ok: true, config: offline });
    expect(validateAgentConfig({ ...offline, reasoningEffort: "high" }).ok).toBe(false);
  });

  it.each([
    { model: "" },
    { model: "custom:abc" },
    { model: "audiolens-agent" },
    { endpoint: "/api/other" },
    { endpoint: "/api/agent?x=1" },
    { endpoint: "/api/agent/" },
  ])("配置与直接请求均拒绝 %j", async (overrides) => {
    const invalid = config(overrides);
    const fetchImpl = vi.fn<typeof fetch>();
    expect(validateAgentConfig(invalid).ok).toBe(false);
    await expect(requestAgentCompletion(invalid, [], { fetchImpl })).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("拒绝非同源端点与越界数值", () => {
    const result = validateAgentConfig({
      schemaVersion: 1,
      enabled: true,
      endpoint: "https://api.example.com/v1",
      model: "m",
      timeoutMs: 999999,
      maxRetries: 9,
      maxTurns: 9,
      maxToolCalls: 99,
      maxIterations: 9,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(" ")).toContain("endpoint");
      expect(result.errors.join(" ")).toContain("timeoutMs");
    }
    expect(isSameOriginEndpoint("//evil.com/x")).toBe(false);
    expect(isSameOriginEndpoint("/api/agent")).toBe(true);
    expect(createOfflineAgentConfig().enabled).toBe(false);
  });
});

describe("Agent Gateway 请求", () => {
  it("成功返回内容与元数据", async () => {
    const calls: string[] = [];
    const result = await requestAgentCompletion(config({ timeoutMs: 12345 }), [{ role: "user", content: "你好" }], {
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(`${String(input)}|${String(init?.body)}`);
        return completion('{"reply":"ok"}');
      }) as typeof fetch,
      retryDelayMs: 0,
      sleep: async () => undefined,
      now: () => 1000,
    });
    expect(result.content).toBe('{"reply":"ok"}');
    expect(result.attempts).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^\/api\/agent\|/);
    expect(calls[0]).toContain('"timeoutMs":12345');
    expect(result.tokensEstimate).toBeGreaterThan(0);
  });

  it("429/5xx 重试两次后成功", async () => {
    let count = 0;
    const events: number[][] = [];
    const result = await requestAgentCompletion(config({ maxRetries: 2 }), [{ role: "user", content: "hi" }], {
      fetchImpl: (async () => {
        count += 1;
        if (count < 3) {
          return new Response("busy", { status: count === 1 ? 429 : 503 });
        }
        return completion('{"reply":"ok"}');
      }) as typeof fetch,
      retryDelayMs: 35,
      onAttempt: (attempt) => events.push([attempt]),
      onRetry: (attempt, delayMs) => events.push([attempt, delayMs]),
      sleep: async (delayMs) => {
        events.push([delayMs]);
      },
    });
    expect(events).toEqual([[1], [1, 35], [35], [2], [2, 70], [70], [3]]);
    expect(result.attempts).toBe(3);
    expect(count).toBe(3);
  });

  it("持续 5xx 抛出 LLM_UNAVAILABLE，4xx 不重试", async () => {
    const retryConfig = config({ maxRetries: 2 });
    let count = 0;
    await expect(
      requestAgentCompletion(retryConfig, [{ role: "user", content: "hi" }], {
        fetchImpl: (async () => {
          count += 1;
          return new Response("fail", { status: 500 });
        }) as typeof fetch,
        retryDelayMs: 0,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
    expect(count).toBe(3);

    let clientErrors = 0;
    await expect(
      requestAgentCompletion(retryConfig, [{ role: "user", content: "hi" }], {
        fetchImpl: (async () => {
          clientErrors += 1;
          return new Response("bad", { status: 401 });
        }) as typeof fetch,
        retryDelayMs: 0,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
    expect(clientErrors).toBe(1);
  });

  it("外部取消抛出 LLM_ABORTED", async () => {
    const controller = new AbortController();
    const pending = requestAgentCompletion(config(), [{ role: "user", content: "hi" }], {
      signal: controller.signal,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as typeof fetch,
    });
    const assertion = expect(pending).rejects.toMatchObject({ code: "LLM_ABORTED" });
    controller.abort();
    await assertion;
  });

  it("未启用时直接失败且不请求网络", async () => {
    let called = 0;
    await expect(
      requestAgentCompletion(createOfflineAgentConfig(), [{ role: "user", content: "hi" }], {
        fetchImpl: (async () => {
          called += 1;
          return completion("{}");
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
    expect(called).toBe(0);
  });
});

describe("LLM 遥测", () => {
  it("统计请求数、错误率、延迟与 token", () => {
    const telemetry = createLlmTelemetry(3);
    telemetry.record({
      requestId: "r1",
      timestamp: "2026-01-01T00:00:00.000Z",
      ok: true,
      attempts: 1,
      latencyMs: 100,
      tokensEstimate: 10,
      errorCode: null,
    });
    telemetry.record({
      requestId: "r2",
      timestamp: "2026-01-01T00:00:01.000Z",
      ok: false,
      attempts: 3,
      latencyMs: 300,
      tokensEstimate: 0,
      errorCode: "LLM_UNAVAILABLE",
    });
    const snapshot = telemetry.snapshot();
    expect(snapshot.requests).toBe(2);
    expect(snapshot.errors).toBe(1);
    expect(snapshot.errorRate).toBeCloseTo(0.5);
    expect(snapshot.averageLatencyMs).toBe(200);
    expect(snapshot.lastErrorCode).toBe("LLM_UNAVAILABLE");
    for (let index = 0; index < 5; index += 1) {
      telemetry.record({
        requestId: `x${index}`,
        timestamp: "2026-01-01T00:00:02.000Z",
        ok: true,
        attempts: 1,
        latencyMs: 1,
        tokensEstimate: 1,
        errorCode: null,
      });
    }
    expect(telemetry.entries()).toHaveLength(3);
    expect(estimateTokens("你好world")).toBeGreaterThan(0);
  });
});
