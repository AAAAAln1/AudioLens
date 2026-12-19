import { describe, expect, it } from "vitest";
import { createTranslationAdapter } from "../../src/core/llm/adapter";
import { createMockFetch, type MockScenario } from "../../src/core/llm/mock";
import { createContractRequest, runContractScenario, runDeterministic } from "../../src/core/llm/contract";
import type { AdapterOptions } from "../../src/core/llm/types";

/**
 * 收集 JSON 全部对象键。
 *
 * @param value 任意值
 * @param output 输出
 * @returns 键集合
 */
function collectKeys(value: unknown, output: Set<string> = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectKeys(item, output);
    }
    return output;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      output.add(key);
      collectKeys(item, output);
    }
  }
  return output;
}

describe("LLM 适配器契约", () => {
  const online = { endpoint: "/api/agent", model: "custom:11111111-2222-4333-8444-555555555555", maxRetries: 0 };
  const run = (scenario: MockScenario) => runContractScenario(scenario, createContractRequest(), online);

  it("valid → 参数生效，来源为 model", async () => {
    const { result, calls } = await run("valid");
    expect(calls).toHaveLength(1);
    expect(result.mode).toBe("llm");
    expect(result.changedKeys).toContain("loudness.targetLufs");
    expect(result.params["loudness.targetLufs"]).toBe(-16);
    expect(result.reasons["loudness.targetLufs"]).toBeTruthy();
  });

  it("invalid-json → 修复一次后降级模板", async () => {
    const { result, calls } = await run("invalid-json");
    expect(calls).toHaveLength(2);
    expect(result.mode).toBe("template");
    expect(result.warnings).toContain("LLM_FALLBACK");
  });

  it("out-of-range → 钳制并记录 clampedKeys", async () => {
    const { result } = await run("out-of-range");
    expect(result.clampedKeys).toContain("loudness.targetLufs");
    expect(result.warnings).toContain("CLAMPED_TOO_MANY");
  });

  it("unknown-key → 修复后仍非法则降级模板", async () => {
    const { result, calls } = await run("unknown-key");
    expect(calls).toHaveLength(2);
    expect(result.mode).toBe("template");
    expect(result.warnings).toContain("LLM_FALLBACK");
  });

  it("missing-key → 缺失键补默认值并记录", async () => {
    const { result } = await run("missing-key");
    expect(result.mode).toBe("llm");
    expect(result.missingKeys).toContain("eq.target");
    expect(result.params["eq.target"]).toEqual([-10, 4.5, 4.5, 2.5, 2, 1.5, 1, 0, 0, 0, 0, 0, -1, -2, -3, -6, -10]);
  });

  it("network-error → 降级模板并标注 LLM_UNAVAILABLE", async () => {
    const { result, calls } = await run("network-error");
    expect(calls).toHaveLength(1);
    expect(result.mode).toBe("template");
    expect(result.warnings).toContain("LLM_UNAVAILABLE");
  });

  it("请求体不包含音频、PCM 或二进制字段", async () => {
    const { calls } = await run("valid");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/agent");
    const body = JSON.parse(calls[0]!.body) as unknown;
    expect(body).toMatchObject({ model: online.model, messages: expect.any(Array) });
    const keys = collectKeys(body);
    for (const forbidden of ["samples", "pcm", "base64", "audio", "file", "path"]) {
      expect(keys.has(forbidden), `请求体不应包含字段 ${forbidden}`).toBe(false);
    }
  });

  it("确定性模式零 fetch 调用", async () => {
    const { result, fetchCalls } = await runDeterministic();
    expect(fetchCalls).toBe(0);
    expect(result.mode).toBe("template");
  });

  it("修复响应合法时返回 LLM 结果", async () => {
    const mock = createMockFetch("invalid-json", "valid");
    const adapter = createTranslationAdapter({
      mode: "llm",
      ...online,
      fetchImpl: mock.fetchImpl,
    });
    const result = await adapter.translate(createContractRequest());
    expect(mock.calls).toHaveLength(2);
    expect(result.mode).toBe("llm");
    expect(result.changedKeys).toContain("loudness.targetLufs");
  });

  it("中止请求抛出 LLM_ABORTED 且不降级", async () => {
    const options: AdapterOptions = {
      mode: "llm",
      ...online,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        })) as typeof fetch,
    };
    const adapter = createTranslationAdapter(options);
    const controller = new AbortController();
    const pending = adapter.translate(createContractRequest(), controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ code: "LLM_ABORTED" });
    controller.abort();
    await assertion;
  });
});
