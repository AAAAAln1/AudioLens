/**
 * LLM Mock：六种固定场景，每次输出完全一致。
 */

/** Mock 场景。 */
export type MockScenario = "valid" | "invalid-json" | "out-of-range" | "unknown-key" | "missing-key" | "network-error";

/** 全部场景。 */
export const MOCK_SCENARIOS: readonly MockScenario[] = [
  "valid",
  "invalid-json",
  "out-of-range",
  "unknown-key",
  "missing-key",
  "network-error",
];

/** 场景内容。 */
export const MOCK_CONTENTS: Record<MockScenario, string> = {
  valid: JSON.stringify({
    params: { "loudness.targetLufs": -16 },
    reasons: { "loudness.targetLufs": "课堂录音需要稳定的响度" },
    confidence: 0.9,
  }),
  "invalid-json": "not json",
  "out-of-range": JSON.stringify({
    params: { "loudness.targetLufs": -100 },
    reasons: { "loudness.targetLufs": "意图要求更响" },
    confidence: 0.8,
  }),
  "unknown-key": JSON.stringify({
    params: { "unknown.param": 1 },
    reasons: { "unknown.param": "不存在的参数" },
    confidence: 0.6,
  }),
  "missing-key": JSON.stringify({
    params: { "loudness.targetLufs": -14 },
    reasons: { "loudness.targetLufs": "意图要求更响" },
    confidence: 0.7,
  }),
  "network-error": "",
};

/** Mock fetch 记录。 */
export interface MockFetch {
  /** fetch 实现。 */
  readonly fetchImpl: typeof fetch;
  /** 请求记录。 */
  readonly calls: { readonly url: string; readonly body: string }[];
}

/**
 * 创建 Mock fetch。
 *
 * @param scenario 场景
 * @param repairScenario 修复请求使用的场景，默认同首轮
 * @returns Mock fetch
 */
export function createMockFetch(scenario: MockScenario, repairScenario: MockScenario = scenario): MockFetch {
  const calls: { url: string; body: string }[] = [];
  let callCount = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    callCount += 1;
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: String(input), body });
    const active = callCount === 1 ? scenario : repairScenario;
    if (active === "network-error") {
      throw new TypeError("fetch failed");
    }
    const content = MOCK_CONTENTS[active];
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchImpl, calls };
}
