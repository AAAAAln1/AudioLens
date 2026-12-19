import { describe, expect, it, vi } from "vitest";
import {
  createOfflineAgentConfig,
  createRequestId,
  createTelemetryEntry,
  isSameOriginEndpoint,
  requestAgentCompletion,
  validateAgentConfig,
  type AgentGatewayConfig,
} from "../../../src/core/llm/gateway";
import { createLlmTelemetry, estimateTokens } from "../../../src/core/llm/telemetry";

/**
 * 构造配置。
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
    timeoutMs: 20000,
    maxRetries: 2,
    maxTurns: 4,
    maxToolCalls: 8,
    maxIterations: 3,
    ...overrides,
  };
}

describe("Gateway 配置边界", () => {
  it("拒绝非对象、版本错误、缺字段与小数", () => {
    expect(validateAgentConfig(null).ok).toBe(false);
    expect(validateAgentConfig({ schemaVersion: 2 }).ok).toBe(false);
    const result = validateAgentConfig({
      schemaVersion: 1,
      enabled: "yes",
      endpoint: "/api/agent",
      model: "",
      timeoutMs: 20000.5,
      maxRetries: -1,
      maxTurns: 0,
      maxToolCalls: 0,
      maxIterations: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThanOrEqual(5);
    }
  });

  it("端点与离线配置", () => {
    expect(isSameOriginEndpoint("/api/agent")).toBe(true);
    expect(isSameOriginEndpoint("api/agent")).toBe(false);
    expect(isSameOriginEndpoint("/api/a b")).toBe(false);
    const offline = createOfflineAgentConfig();
    expect(offline.enabled).toBe(false);
    expect(offline.endpoint).toBe("/api/agent");
    expect(createRequestId()).toMatch(/^req-/);
  });
});

describe("Gateway 传输错误映射", () => {
  it("413 保留状态且不触发重试", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 413 }));
    const onRetry = vi.fn();
    await expect(requestAgentCompletion(config(), [], { fetchImpl, onRetry })).rejects.toMatchObject({
      code: "LLM_UNAVAILABLE",
      details: { status: 413 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("即使内容完整也拒绝被标记为截断的响应", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ choices: [{ finish_reason: "length", message: { content: "{}" } }] }),
    );
    await expect(requestAgentCompletion(config(), [], { fetchImpl })).rejects.toMatchObject({
      code: "LLM_RESPONSE_INVALID",
      details: { status: 200 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["正文", "退避"])(
    "%s挂起期间取消立即退出",
    async (phase) => {
      const controller = new AbortController();
      const hang = () => new Promise<never>(() => queueMicrotask(() => controller.abort()));
      const fetchImpl = vi.fn(async () => {
        const response = new Response(null, { status: phase === "正文" ? 200 : 408 });
        response.json = hang;
        return response;
      });
      await expect(
        requestAgentCompletion(config(), [], {
          fetchImpl,
          signal: controller.signal,
          sleep: hang,
        }),
      ).rejects.toMatchObject({ code: "LLM_ABORTED" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
    1000,
  );

  it("正文传输断开后重试，JSON 语法错误直接拒绝", async () => {
    const disconnected = new Response();
    disconnected.json = async () => {
      throw new TypeError("terminated");
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(disconnected)
      .mockResolvedValueOnce(new Response("{"));
    const sleep = vi.fn(async () => undefined);
    await expect(requestAgentCompletion(config(), [], { fetchImpl, sleep })).rejects.toMatchObject({
      code: "LLM_RESPONSE_INVALID",
      details: { status: 200 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("正文超时后重试，下一次拥有独立超时预算", async () => {
    vi.useFakeTimers();
    try {
      const stalled = new Response();
      stalled.json = () => new Promise<never>(() => undefined);
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(stalled)
        .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "ok" } }] }));
      const pending = requestAgentCompletion(config({ timeoutMs: 1000 }), [], { fetchImpl });
      await vi.advanceTimersByTimeAsync(1249);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ attempts: 2, content: "ok" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("超时映射为 LLM_UNAVAILABLE", async () => {
    await expect(
      requestAgentCompletion(config({ timeoutMs: 5, maxRetries: 0 }), [{ role: "user", content: "hi" }], {
        fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
  });

  it("非 JSON 响应与缺失 content 映射为 LLM_RESPONSE_INVALID", async () => {
    await expect(
      requestAgentCompletion(config(), [{ role: "user", content: "hi" }], {
        fetchImpl: (async () => new Response("not json", { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });

    await expect(
      requestAgentCompletion(config(), [{ role: "user", content: "hi" }], {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ choices: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });

    await expect(
      requestAgentCompletion(config(), [{ role: "user", content: "hi" }], {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
  });

  it("网络异常按预算重试", async () => {
    let calls = 0;
    await expect(
      requestAgentCompletion(config(), [{ role: "user", content: "hi" }], {
        fetchImpl: (async () => {
          calls += 1;
          throw new Error("boom");
        }) as typeof fetch,
        retryDelayMs: 0,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
    expect(calls).toBe(3);
  });

  it("重试耗尽后保留最后一次错误码", async () => {
    let calls = 0;
    await expect(
      requestAgentCompletion(config({ maxRetries: 1 }), [{ role: "user", content: "hi" }], {
        fetchImpl: (async () => {
          calls += 1;
          return new Response("busy", { status: 429 });
        }) as typeof fetch,
        retryDelayMs: 0,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE", details: { status: 429 } });
    expect(calls).toBe(2);
  });
});

describe("遥测与估算边界", () => {
  it("空快照、记录构造与中文估算", () => {
    const telemetry = createLlmTelemetry();
    const empty = telemetry.snapshot();
    expect(empty.requests).toBe(0);
    expect(empty.errorRate).toBe(0);
    expect(empty.lastErrorCode).toBeNull();
    const entry = createTelemetryEntry("req-1", true, 1, 12, 34, null, "2026-01-01T00:00:00.000Z");
    telemetry.record(entry);
    expect(telemetry.entries()).toHaveLength(1);
    expect(telemetry.snapshot().tokensEstimateTotal).toBe(34);
    expect(estimateTokens("你好")).toBeGreaterThanOrEqual(2);
    expect(estimateTokens("")).toBe(0);
  });
});
