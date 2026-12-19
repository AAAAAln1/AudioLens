/**
 * Agent LLM 计划请求：网关关闭、修复、遥测与异常路径。
 */
import { describe, expect, it } from "vitest";
import { loadAgentConfig } from "../../../src/app/agent-config";
import { requestAgentPlan } from "../../../src/app/agent-llm";
import { buildSystemPrompt } from "../../../src/core/agent/llm-bridge";
import type { AgentGatewayConfig } from "../../../src/core/llm/gateway";

/**
 * 构造 Gateway 配置。
 *
 * @param overrides 覆盖字段
 * @returns 配置
 */
function gateway(overrides: Partial<AgentGatewayConfig> = {}): AgentGatewayConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    endpoint: "/api/agent",
    model: "custom:11111111-2222-4333-8444-555555555555",
    timeoutMs: 20000,
    maxRetries: 2,
    maxTurns: 4,
    maxToolCalls: 8,
    maxIterations: 3,
    ...overrides,
  };
}

const VALID_PLAN = JSON.stringify({
  reply: "好的。",
  goal: {
    type: "loudness",
    target: { lufs: -14, truePeakDbtp: -1 },
    tolerance: { lufs: 0.3, truePeakDbtp: 0.1 },
    constraints: ["no_clipping"],
    measurable: true,
  },
  plan: {
    mode: "direct",
    steps: [
      {
        stepId: "step-1",
        tool: "apply_params",
        args: { params: { "loudness.targetLufs": -14 } },
        reason: "提高响度",
        requiresApproval: false,
      },
    ],
  },
});

/**
 * 构造记录信号与请求体的 fetch。
 *
 * @param contents 每次返回内容
 * @returns fetch 与记录
 */
function fetchQueue(contents: string[]): {
  fetchImpl: typeof fetch;
  calls: () => number;
  signals: (AbortSignal | null | undefined)[];
} {
  let count = 0;
  const signals: (AbortSignal | null | undefined)[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init?.signal);
    const content = contents[Math.min(count, contents.length - 1)] ?? "";
    count += 1;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls: () => count, signals };
}

describe("requestAgentPlan", () => {
  it("首次提示和协议修复都给出 EQ、阶数和评估依赖约束", async () => {
    const mock = fetchQueue([VALID_PLAN.slice(0, -1), VALID_PLAN]);
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = (url, init) => {
      bodies.push(String(init?.body));
      return mock.fetchImpl(url, init);
    };
    await requestAgentPlan({ gateway: gateway(), fetchImpl }, [{ role: "system", content: buildSystemPrompt() }]);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      const prompt = JSON.parse(body).messages.at(-1).content;
      expect(prompt).toMatch(/eq\.maxCut.*eq\.maxBoost.*17/);
      expect(prompt).toMatch(/filter\.highPassOrder.*"1".*"4"/);
      expect(prompt).toMatch(/apply_params.*compare_metrics.*evaluate_goal/);
    }
  });

  it("Gateway 关闭时不发起请求", async () => {
    const mock = fetchQueue([VALID_PLAN]);
    const result = await requestAgentPlan({ gateway: gateway({ enabled: false }), fetchImpl: mock.fetchImpl }, [
      { role: "user", content: "更响" },
    ]);
    expect(result.response).toBeNull();
    expect(result.errorCode).toBe("LLM_UNAVAILABLE");
    expect(mock.calls()).toBe(0);
  });

  it("首次合法输出直接返回并记录成功遥测", async () => {
    const mock = fetchQueue([VALID_PLAN]);
    const entries: { ok: boolean; errorCode: string | null; timestamp: string }[] = [];
    const result = await requestAgentPlan(
      {
        gateway: gateway(),
        fetchImpl: mock.fetchImpl,
        onTelemetry: (entry) => entries.push({ ok: entry.ok, errorCode: entry.errorCode, timestamp: entry.timestamp }),
      },
      [{ role: "user", content: "更响" }],
    );
    expect(result.response).not.toBeNull();
    expect(result.repaired).toBe(false);
    expect(result.errorCode).toBeNull();
    expect(mock.calls()).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.ok).toBe(true);
    expect(entries[0]?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("非法输出修复一次后成功，并透传中止信号", async () => {
    const mock = fetchQueue(["not json", VALID_PLAN]);
    const controller = new AbortController();
    const result = await requestAgentPlan(
      { gateway: gateway(), fetchImpl: mock.fetchImpl },
      [{ role: "user", content: "更响" }],
      controller.signal,
    );
    expect(result.response).not.toBeNull();
    expect(result.repaired).toBe(true);
    expect(mock.calls()).toBe(2);
    expect(mock.signals).toHaveLength(2);
    expect(mock.signals[0]).toBeInstanceOf(AbortSignal);
    expect(mock.signals[1]).toBeInstanceOf(AbortSignal);
  });

  it("两次非法输出返回解析失败并记录失败遥测", async () => {
    const mock = fetchQueue(["bad", "still bad"]);
    const entries: { ok: boolean; errorCode: string | null }[] = [];
    const result = await requestAgentPlan(
      {
        gateway: gateway(),
        fetchImpl: mock.fetchImpl,
        onTelemetry: (entry) => entries.push({ ok: entry.ok, errorCode: entry.errorCode }),
      },
      [{ role: "user", content: "更响" }],
    );
    expect(result.response).toBeNull();
    expect(result.errorCode).toBe("LLM_PARSE_FAILED");
    expect(result.errorMessage).toContain("两次均不合法");
    expect(entries.at(-1)).toEqual({ ok: false, errorCode: "LLM_PARSE_FAILED" });
  });

  it("请求异常时返回类型化错误码", async () => {
    const fetchImpl = (async () => {
      throw new Error("网络断开");
    }) as typeof fetch;
    const entries: { ok: boolean; errorCode: string | null }[] = [];
    const result = await requestAgentPlan(
      {
        gateway: gateway(),
        fetchImpl,
        onTelemetry: (entry) => entries.push({ ok: entry.ok, errorCode: entry.errorCode }),
      },
      [{ role: "user", content: "更响" }],
    );
    expect(result.response).toBeNull();
    expect(result.errorCode).toBe("LLM_UNAVAILABLE");
    expect(result.errorMessage).toBe("LLM 网络请求失败");
    expect(result.errorMessage).not.toContain("网络断开");
    expect(entries.at(-1)).toEqual({ ok: false, errorCode: "LLM_UNAVAILABLE" });
  });
});

describe("loadAgentConfig", () => {
  it("合法配置原样返回，非法配置降级离线", () => {
    const valid = loadAgentConfig(gateway());
    expect(valid.errors).toEqual([]);
    expect(valid.config.enabled).toBe(true);
    const invalid = loadAgentConfig(gateway({ endpoint: "http://evil.example.com" }));
    expect(invalid.errors.length).toBeGreaterThan(0);
    expect(invalid.config.enabled).toBe(false);
  });
});
