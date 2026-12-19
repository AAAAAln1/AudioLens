import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestAgentPlan, type AgentLlmDeps, type AgentLlmRequestResult } from "../../../src/app/agent-llm";
import { createOfflineAgentConfig, type GatewayMessage } from "../../../src/core/llm/gateway";
import { estimateTokens, type LlmTelemetryEntry } from "../../../src/core/llm/telemetry";

const HISTORY: readonly GatewayMessage[] = [
  { role: "system", content: "音频助手" },
  { role: "user", content: "检查响度" },
  { role: "assistant", content: "已检查" },
  { role: "user", content: "解释结果" },
];
const MINIMAL = [HISTORY[0]!, HISTORY[3]!];
const VALID = JSON.stringify({ reply: "响度正常" });
const INVALID = JSON.stringify({ reply: "" });
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

/** 仅替换传输层，数字表示 HTTP 错误，字符串表示模型原文。 */
function scenario(queue: readonly (number | string)[], maxRetries = 2) {
  const bodies: GatewayMessage[][] = [];
  const stages: string[] = [];
  const labels: string[] = [];
  const entries: LlmTelemetryEntry[] = [];
  const controller = new AbortController();
  const deps: AgentLlmDeps = {
    gateway: {
      ...createOfflineAgentConfig(),
      enabled: true,
      model: "custom:11111111-2222-4333-8444-555555555555",
      maxRetries,
    },
    fetchImpl: async (_, init) => {
      const next = queue[bodies.length];
      bodies.push(JSON.parse(String(init?.body)).messages);
      if (next === undefined) return new Response(null, { status: 400 });
      if (typeof next === "number") return new Response(null, { status: next });
      return Response.json({ choices: [{ message: { role: "assistant", content: next } }] });
    },
    now: () => TIMESTAMP,
    onProgress(stage, label, attempt) {
      stages.push(`${stage}:${attempt}`);
      labels.push(label);
    },
    onTelemetry: (entry) => entries.push(entry),
  };
  const start = (messages = HISTORY) => requestAgentPlan(deps, messages, controller.signal);
  async function run() {
    const pending = start();
    await vi.runAllTimersAsync();
    return pending;
  }

  /** 只有拿到模型原文的请求才计入 token，协议非法的原文也要计入。 */
  function checkTelemetry(result: AgentLlmRequestResult, errorCode: string | null, latencyMs = 0) {
    const tokensEstimate = bodies.reduce((total, messages, index) => {
      const reply = queue[index];
      if (typeof reply !== "string") return total;
      return total + estimateTokens(reply) + messages.reduce((sum, item) => sum + estimateTokens(item.content), 0);
    }, 0);
    expect(result).toMatchObject({ errorCode, latencyMs, tokensEstimate, requestId: expect.stringMatching(/^req-/) });
    expect(entries).toEqual([
      {
        requestId: result.requestId,
        timestamp: TIMESTAMP,
        ok: errorCode === null,
        attempts: bodies.length,
        latencyMs,
        tokensEstimate,
        errorCode,
      },
    ]);
  }
  return { deps, bodies, stages, labels, entries, controller, start, run, checkTelemetry };
}

describe("requestAgentPlan 整轮恢复", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("首次请求和压缩后各消耗一次重试，修复遇到 503 时预算已耗尽", async () => {
    const s = scenario([503, 413, 429, INVALID, 503, VALID]);
    const result = await s.run();
    expect(s.bodies).toHaveLength(5);
    expect(s.bodies.slice(0, 4)).toEqual([HISTORY, HISTORY, MINIMAL, MINIMAL]);
    expect(s.bodies[4]?.slice(0, -2)).toEqual(MINIMAL);
    expect(s.stages).toEqual([
      "request:1",
      "retry:2",
      "request:2",
      "request:3",
      "retry:4",
      "request:4",
      "proposing:4",
      "repair:5",
    ]);
    expect(s.labels[3]).toContain("精简");
    expect(result).toMatchObject({ response: null, repaired: true, errorMessage: expect.stringContaining("503") });
    s.checkTelemetry(result, "LLM_UNAVAILABLE", 500);
  });

  it("剩余一次重试可用于修复，重试保留修复上下文和全局尝试序号", async () => {
    const s = scenario([429, INVALID, 503, VALID]);
    const result = await s.run();
    expect(s.bodies).toHaveLength(4);
    expect(s.bodies[2]).toEqual([
      ...HISTORY,
      { role: "assistant", content: INVALID },
      { role: "user", content: expect.stringMatching(/修正后的 JSON[\s\S]*1\. reply/) },
    ]);
    expect(s.bodies[3]).toEqual(s.bodies[2]);
    expect(s.stages).toEqual([
      "request:1",
      "retry:2",
      "request:2",
      "proposing:2",
      "repair:3",
      "retry:4",
      "repair:4",
      "proposing:4",
    ]);
    expect(result).toMatchObject({ response: { reply: "响度正常" }, repaired: true, errorMessage: null });
    s.checkTelemetry(result, null, 500);
  });

  it("零重试仍允许协议修复和一次 413 压缩，保留本轮问题、脱敏原文和修复指令", async () => {
    const s = scenario([`/tmp/demo.wav token=example ${"坏".repeat(4000)}`, 413, VALID], 0);
    const result = await s.run();
    const repair = s.bodies[1]!;
    expect(repair.slice(0, -2)).toEqual(HISTORY);
    expect(repair.at(-2)?.content).toHaveLength(3800);
    expect(repair.at(-2)?.content).toMatch(/^\[路径\] \[已隐藏\]/);
    expect(s.bodies[2]).toEqual([...MINIMAL, ...repair.slice(-2)]);
    expect(s.stages).toEqual(["request:1", "proposing:1", "repair:2", "repair:3", "proposing:3"]);
    expect(result).toMatchObject({ repaired: true, response: { reply: "响度正常" } });
    s.checkTelemetry(result, null);
  });

  it("压缩后再收到 413 不会重复压缩或消耗普通重试", async () => {
    const s = scenario([413, 413, VALID]);
    const result = await s.run();
    expect(s.bodies).toEqual([HISTORY, MINIMAL]);
    expect(s.stages).toEqual(["request:1", "request:2"]);
    expect(result).toMatchObject({ repaired: false, response: null, errorMessage: expect.stringContaining("413") });
    s.checkTelemetry(result, "LLM_UNAVAILABLE");
  });

  it("最小上下文遇到 413 立即终止", async () => {
    const s = scenario([413, VALID]);
    const result = await s.start(MINIMAL);
    expect(s.bodies).toEqual([MINIMAL]);
    s.checkTelemetry(result, "LLM_UNAVAILABLE");
  });

  it("压缩后连续两次协议非法只修复一次，失败遥测累计两次返回", async () => {
    const s = scenario([413, "bad", INVALID, VALID]);
    const result = await s.run();
    expect(s.stages).toEqual(["request:1", "request:2", "proposing:2", "repair:3", "proposing:3"]);
    expect(result).toMatchObject({ repaired: true, response: null, errorMessage: expect.stringContaining("reply") });
    s.checkTelemetry(result, "LLM_PARSE_FAILED");
  });

  it("预先取消不发请求，记录零次尝试", async () => {
    const s = scenario([VALID]);
    s.controller.abort();
    const result = await s.start();
    expect(s.bodies).toEqual([]);
    expect(s.stages).toEqual([]);
    s.checkTelemetry(result, "LLM_ABORTED");
  });

  it("修复退避中取消，清理定时器且不计入尚未开始的尝试", async () => {
    const s = scenario([INVALID, 503, VALID]);
    const pending = s.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(s.stages).toEqual(["request:1", "proposing:1", "repair:2", "retry:3"]);
    s.controller.abort();
    const result = await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(s.bodies).toHaveLength(2);
    expect(result).toMatchObject({ response: null, repaired: true });
    s.checkTelemetry(result, "LLM_ABORTED", 100);
  });

  it("请求进行中取消，即使传输层不响应也立即结束并清理超时", async () => {
    const s = scenario([]);
    const signals: AbortSignal[] = [];
    const pending = requestAgentPlan(
      {
        ...s.deps,
        fetchImpl: (_, init) => {
          signals.push(init!.signal!);
          s.bodies.push(JSON.parse(String(init?.body)).messages);
          return new Promise<Response>(() => {});
        },
      },
      HISTORY,
      s.controller.signal,
    );
    await vi.advanceTimersByTimeAsync(50);
    s.controller.abort();
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(signals[0]?.aborted).toBe(true);
    expect(s.stages).toEqual(["request:1"]);
    expect(vi.getTimerCount()).toBe(0);
    s.checkTelemetry(result, "LLM_ABORTED", 50);
  });

  it("进入校验阶段时取消，不能交付已取消的回复", async () => {
    const s = scenario([VALID]);
    const result = await requestAgentPlan(
      {
        ...s.deps,
        onProgress(stage) {
          if (stage === "proposing") s.controller.abort();
        },
      },
      HISTORY,
      s.controller.signal,
    );
    expect({ response: result.response, entries: s.entries.map((entry) => entry.errorCode) }).toEqual({
      response: null,
      entries: ["LLM_ABORTED"],
    });
    s.checkTelemetry(result, "LLM_ABORTED");
  });

  it("遥测回调抛错不应重复上报或破坏已校验的结果", async () => {
    const s = scenario([VALID]);
    const result = await requestAgentPlan(
      {
        ...s.deps,
        onTelemetry(entry) {
          s.entries.push(entry);
          if (s.entries.length === 1) throw new Error("遥测不可用");
        },
      },
      HISTORY,
    );
    expect(s.entries.map((entry) => entry.errorCode)).toEqual([null]);
    expect(result.response?.reply).toBe("响度正常");
  });
});
