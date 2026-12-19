import { describe, expect, it, vi } from "vitest";
import { useTranslation } from "../../src/app/useTranslation";
import { createTranslationAdapter, parseAndValidate, resolveMode } from "../../src/core/llm/adapter";
import { createContractRequest, runContractScenario, runDeterministic } from "../../src/core/llm/contract";
import { createMockFetch, type MockScenario } from "../../src/core/llm/mock";
import { parseModelOutput, stripCodeFence } from "../../src/core/llm/parse";
import type { TranslationRequest } from "../../src/core/llm/types";

/**
 * 构造响应。
 *
 * @param content 内容
 * @param status 状态码
 * @returns Response
 */
function responseOf(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * 构造请求。
 *
 * @returns 请求
 */
function request(): TranslationRequest {
  return createContractRequest();
}

describe("parseModelOutput", () => {
  it("剥离代码块并提取 JSON", () => {
    const result = parseModelOutput('```json\n{"a":1}\n```');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ a: 1 });
    }
    expect(stripCodeFence("no fence")).toBe("no fence");
  });

  it("空响应、无 JSON 与非法 JSON 分类", () => {
    expect(parseModelOutput("   ")).toMatchObject({ ok: false, code: "EMPTY_RESPONSE" });
    expect(parseModelOutput("not json")).toMatchObject({ ok: false, code: "NO_JSON_OBJECT" });
    expect(parseModelOutput("{invalid}")).toMatchObject({ ok: false, code: "INVALID_JSON" });
  });
});

describe("resolveMode", () => {
  it("默认确定性，显式 llm 时切换", () => {
    expect(resolveMode({})).toBe("deterministic");
    expect(resolveMode({ mode: "llm" })).toBe("llm");
  });
});

describe("parseAndValidate", () => {
  const base = request();
  const validPayload = JSON.stringify({
    params: { "loudness.targetLufs": -16 },
    reasons: { "loudness.targetLufs": "响度归一" },
    confidence: 0.8,
  });

  it("合法输出转换为全量参数", () => {
    const result = parseAndValidate(validPayload, base);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.mode).toBe("llm");
      expect(result.result.changedKeys).toContain("loudness.targetLufs");
      expect(result.result.missingKeys).toContain("eq.target");
    }
  });

  it("拒绝旧版 v1 参数 Schema 摘要", () => {
    const legacy = {
      ...base,
      schema: { ...base.schema, schemaVersion: 1 },
    } as unknown as TranslationRequest;
    const result = parseAndValidate(validPayload, legacy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]).toContain("SCHEMA_VERSION");
    }
  });

  it("顶层非对象、额外字段与错误 confidence", () => {
    expect(parseAndValidate("[]", base).ok).toBe(false);
    const extra = JSON.stringify({ params: {}, reasons: {}, confidence: 0.5, extra: 1 });
    expect(parseAndValidate(extra, base)).toMatchObject({ ok: false });
    const badConfidence = JSON.stringify({ params: {}, reasons: {}, confidence: 2 });
    expect(parseAndValidate(badConfidence, base)).toMatchObject({ ok: false });
    const missingSections = JSON.stringify({ params: [], reasons: [], confidence: "x" });
    const result = parseAndValidate(missingSections, base);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("未知键、NaN、枚举与数组长度错误", () => {
    const unknown = JSON.stringify({
      params: { "unknown.param": 1 },
      reasons: { "unknown.param": "x" },
      confidence: 0.5,
    });
    expect(parseAndValidate(unknown, base)).toMatchObject({ ok: false });
    const nan = JSON.stringify({
      params: { "loudness.targetLufs": null },
      reasons: { "loudness.targetLufs": "x" },
      confidence: 0.5,
    });
    expect(parseAndValidate(nan, base)).toMatchObject({ ok: false });
    const badEnum = JSON.stringify({
      params: { "output.bitDepth": "99" },
      reasons: { "output.bitDepth": "x" },
      confidence: 0.5,
    });
    expect(parseAndValidate(badEnum, base)).toMatchObject({ ok: false });
    const badArray = JSON.stringify({
      params: { "eq.target": [0, 1] },
      reasons: { "eq.target": "x" },
      confidence: 0.5,
    });
    expect(parseAndValidate(badArray, base)).toMatchObject({ ok: false });
  });

  it("缺失理由回退默认并记录", () => {
    const result = parseAndValidate(
      JSON.stringify({ params: { "loudness.targetLufs": -14 }, reasons: {}, confidence: 0.5 }),
      base,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.changedKeys).toHaveLength(0);
      expect(result.result.warnings).toContain("MISSING_REASONS:1");
      expect(result.result.params["loudness.targetLufs"]).toBe(-16);
    }
  });

  it("多个变更中少量钳制不降级", () => {
    const payload = JSON.stringify({
      params: {
        "loudness.targetLufs": -100,
        "eq.iterations": 3,
        "eq.step": 0.9,
        "dynamics.ratio": 2.5,
        "peak.peakIterations": 5,
        "filter.deEssAmountDb": 4,
      },
      reasons: {
        "loudness.targetLufs": "更响",
        "eq.iterations": "迭代",
        "eq.step": "步长",
        "dynamics.ratio": "压缩",
        "peak.peakIterations": "峰值",
        "filter.deEssAmountDb": "齿音",
      },
      confidence: 0.8,
    });
    const result = parseAndValidate(payload, base);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.clampedKeys).toContain("loudness.targetLufs");
      expect(result.result.params["loudness.targetLufs"]).toBe(-24);
    }
  });
});

describe("适配器场景", () => {
  const online = { endpoint: "/api/agent", model: "custom:12345678-1234-4567-8abc-123456789abc" };

  it("六种 Mock 场景结果稳定", async () => {
    const run = (scenario: MockScenario) => runContractScenario(scenario, request(), { ...online, maxRetries: 0 });
    const valid = await run("valid");
    expect(valid.result.mode).toBe("llm");
    expect(valid.result.changedKeys).toContain("loudness.targetLufs");
    const invalid = await run("invalid-json");
    expect(invalid.result.warnings).toContain("LLM_FALLBACK");
    const outOfRange = await run("out-of-range");
    expect(outOfRange.result.clampedKeys).toContain("loudness.targetLufs");
    const unknown = await run("unknown-key");
    expect(unknown.result.warnings).toContain("LLM_FALLBACK");
    const missing = await run("missing-key");
    expect(missing.result.missingKeys).toContain("eq.target");
    const network = await run("network-error");
    expect(network.calls).toHaveLength(1);
    expect(network.result.warnings).toContain("LLM_UNAVAILABLE");
  });

  it("确定性模式零网络", async () => {
    const deterministic = await runDeterministic();
    expect(deterministic.fetchCalls).toBe(0);
    expect(deterministic.result.mode).toBe("template");
  });

  it.each([{ endpoint: "" }, { endpoint: "/other" }, { model: "" }, { model: "mock" }])(
    "非法配置 %j 零网络降级",
    async (invalid) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const adapter = createTranslationAdapter({ mode: "llm", ...online, ...invalid, fetchImpl });
      const result = await adapter.translate(request());
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(result.mode).toBe("template");
      expect(result.warnings).toContain("LLM_UNAVAILABLE");
    },
  );

  it("透传超时与回调，失败遥测记录实际尝试次数", async () => {
    const onAttempt = vi.fn();
    const onRetry = vi.fn();
    const onTelemetry = vi.fn();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(responseOf("", 503))
      .mockResolvedValueOnce(responseOf("", 413));
    const adapter = createTranslationAdapter({
      mode: "llm",
      ...online,
      timeoutMs: 13579,
      fetchImpl,
      onAttempt,
      onRetry,
      onTelemetry,
    });
    expect((await adapter.translate(request())).mode).toBe("template");
    expect(onAttempt.mock.calls).toEqual([[1], [2]]);
    expect(onRetry.mock.calls).toEqual([[1, 250]]);
    expect(onTelemetry).toHaveBeenCalledWith(expect.objectContaining({ ok: false, attempts: 2 }));
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).toBe(online.endpoint);
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: online.model, timeoutMs: 13579 });
    }
  });

  it("非 2xx 与空内容降级", async () => {
    const httpError = createTranslationAdapter({
      mode: "llm",
      ...online,
      maxRetries: 0,
      fetchImpl: (async () => responseOf("", 500)) as typeof fetch,
    });
    const failed = await httpError.translate(request());
    expect(failed.warnings).toContain("LLM_UNAVAILABLE");

    const empty = createTranslationAdapter({
      mode: "llm",
      ...online,
      fetchImpl: (async () => responseOf("   ")) as typeof fetch,
    });
    const emptyResult = await empty.translate(request());
    expect(emptyResult.warnings).toContain("LLM_UNAVAILABLE");
  });

  it("修复成功返回 LLM 结果", async () => {
    const mock = createMockFetch("invalid-json", "valid");
    const adapter = createTranslationAdapter({
      mode: "llm",
      ...online,
      fetchImpl: mock.fetchImpl,
    });
    const result = await adapter.translate(request());
    expect(mock.calls).toHaveLength(2);
    expect(result.mode).toBe("llm");
  });

  it("请求超时后降级模板", async () => {
    const adapter = createTranslationAdapter({
      mode: "llm",
      ...online,
      maxRetries: 0,
      timeoutMs: 20,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
        })) as typeof fetch,
    });
    const result = await adapter.translate(request());
    expect(result.mode).toBe("template");
    expect(result.warnings).toContain("LLM_UNAVAILABLE");
  });

  it("中止抛出 LLM_ABORTED", async () => {
    const adapter = createTranslationAdapter({
      mode: "llm",
      ...online,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as typeof fetch,
    });
    const controller = new AbortController();
    const pending = adapter.translate(request(), controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ code: "LLM_ABORTED" });
    controller.abort();
    await assertion;
  });
});

describe("useTranslation", () => {
  it("确定性翻译转换为提案", async () => {
    const service = useTranslation({ mode: "deterministic" });
    const result = await service.translate(request());
    const proposal = service.toProposal(result);
    expect(proposal.mode).toBe("template");
    expect(Object.keys(proposal.proposal).length).toBe(result.changedKeys.length);
    for (const [key, entry] of Object.entries(proposal.proposal)) {
      expect(result.params[key]).toEqual(entry.value);
      expect(entry.reason).toBeTruthy();
    }
  });
});
