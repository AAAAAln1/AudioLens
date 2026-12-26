import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { runAgentSmoke } from "../../../scripts/agent-live-smoke";

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!();
});

async function upstream(content: string) {
  const seen: string[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    seen.push(raw);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("端口获取失败");
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { url: `http://127.0.0.1:${address.port}/v1/chat/completions`, seen };
}

describe("真实模型烟测", () => {
  it("通过同源网关验证文字摘要、协议 JSON 与本地参数预检", async () => {
    const content = JSON.stringify({
      reply: "把整体响度设到 -14 LUFS。",
      goal: {
        type: "loudness",
        target: { lufs: -14 },
        tolerance: { lufs: 0.5 },
        constraints: ["no_clipping", "no_nan", "no_output_over_1", "no_regression", "param_range"],
        measurable: true,
      },
      plan: {
        mode: "direct",
        steps: [
          {
            stepId: "loudness-1",
            tool: "apply_params",
            args: { params: { "loudness.targetLufs": -14 } },
            reason: "达到目标响度",
            requiresApproval: false,
          },
        ],
      },
    });
    const target = await upstream(content);
    const report = await runAgentSmoke({ endpoint: target.url, modelId: "test-model", apiKey: "local-test-key" });
    expect(report).toMatchObject({ planMode: "direct", steps: 1, applied: ["loudness.targetLufs"], messages: 2 });
    const sent = JSON.parse(target.seen[0]!) as { messages: Array<Record<string, unknown>>; model: string };
    expect(sent.model).toBe("test-model");
    expect(sent.messages).toHaveLength(2);
    expect(sent.messages.every((message) => Object.keys(message).sort().join(",") === "content,role")).toBe(true);
    expect(target.seen[0]).not.toContain("local-test-key");
  });

  it("回复不是 Agent 协议 JSON 时失败，且不在错误里泄露 API Key", async () => {
    const target = await upstream("这只是普通文字回复，不是 JSON。");
    const error = await runAgentSmoke({ endpoint: target.url, modelId: "test-model", apiKey: "local-test-key" }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("不符合 Agent");
    expect((error as Error).message).not.toContain("local-test-key");
  });
});
