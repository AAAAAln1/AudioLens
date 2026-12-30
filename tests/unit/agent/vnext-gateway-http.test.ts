import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { createAgentGateway } from "../../../scripts/agent-gateway";
import { createModelTransport } from "../../../src/app/agent-vnext/transport";
import { createOfflineAgentConfig, requestAgentStream } from "../../../src/core/llm/gateway";
import { createReplyExtractor } from "../../../src/core/agent/stream-json";
import { createStreamingRedactor } from "../../../src/core/agent/redact";

const model = "custom:4a897ab3-a925-431a-8191-bb434d925aad";
const messages = [
  { role: "system", content: "约束" },
  { role: "user", content: "问题" },
] as const;
const config = { ...createOfflineAgentConfig(), enabled: true, model, timeoutMs: 3000, maxRetries: 3 };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function listen() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("没有回环端口");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function setup(handler: RequestListener) {
  const upstream = await listen();
  const gateway = await listen();
  const calls: Record<string, unknown>[] = [];
  upstream.server.on("request", async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    handler(req, res);
  });
  const slots = { active: 0 };
  gateway.server.on(
    "request",
    createAgentGateway(
      gateway.origin,
      () => ({
        id: model,
        key: "mock-key-local",
        draft: {
          name: "local",
          modelId: "local",
          url: upstream.origin + "/chat/completions",
          fullUrl: true,
          jsonMode: true,
          effort: "off",
        },
      }),
      fetch,
      3000,
      slots,
    ).handle,
  );
  const fetchImpl: typeof fetch = (input, init) =>
    fetch(gateway.origin + String(input), { ...init, headers: { ...init?.headers, Origin: gateway.origin } });
  const telemetry = vi.fn();
  const transport = createModelTransport({ getGateway: () => config, fetchImpl, onTelemetry: telemetry });
  const options = {
    decisionId: 1,
    attemptId: 1,
    requestId: "test",
    signal: new AbortController().signal,
    stream: true,
    onPhase: vi.fn(),
    onDelta: vi.fn(),
  };
  return { calls, slots, fetchImpl, telemetry, options, send: () => transport.send(messages, options) };
}

function chunk(content: string, finish_reason: string | null = null) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] })}\r\n\r\n`;
}

it("双回环：首段可见后才允许上游继续，忽略非零候选和私有推理，末尾 usage 不追加正文", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const test = await setup(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      ': ping\r\n\r\ndata: {"choices":\r\ndata: [{"index":1,"delta":{"content":"备用"}},{"index":0,"delta":{"reasoning_content":"私密"}}]}\r\n\r\n',
    );
    const bytes = Buffer.from(chunk('{"reply":"首段'));
    const split = bytes.indexOf("首") + 1;
    res.write(bytes.subarray(0, split));
    res.write(bytes.subarray(split));
    await gate;
    res.write(chunk("，mock-"));
    res.write(chunk('key-local。完成"}', "stop"));
    res.end('data: {"choices":[],"usage":{}}\n\ndata: [DONE]\n\n');
  });
  const result = test.send();
  try {
    await vi.waitFor(() => expect(test.options.onDelta).toHaveBeenCalledWith("首段"));
    expect(test.slots.active).toBe(1);
    expect(test.options.onPhase.mock.calls).toEqual([["reasoning"], ["request"]]);
  } finally {
    release();
  }
  expect(await result).toMatchObject({ kind: "ok", content: '{"reply":"首段，[已隐藏]。完成"}' });
  expect(JSON.stringify([test.options.onDelta.mock.calls, test.telemetry.mock.calls])).not.toMatch(
    /私密|备用|mock-key/,
  );
  expect(test.calls).toEqual([expect.objectContaining({ stream: true, messages })]);
});

it.each([400, 422, 406, 415, 501])("明确拒绝流 HTTP %i 只报告一次，由调度器决定是否降级", async (status) => {
  const test = await setup((_, res) =>
    res.writeHead(status).end('{"error":{"param":"stream","code":"unsupported_parameter"}}'),
  );
  expect(await test.send()).toMatchObject({ kind: "error", refusedStream: true, retryable: false });
  expect(test.calls).toHaveLength(1);
});

it.each([400, 413, 429, 503])("普通错误 HTTP %i 不按错误文案重发", async (status) => {
  const test = await setup((_, res) => res.writeHead(status).end('{"error":{"message":"stream unsupported"}}'));
  const result = await test.send();
  expect(result).toMatchObject({ kind: "error", status });
  expect(result).not.toHaveProperty("refusedStream");
  expect(test.calls).toHaveLength(1);
});

it("JSON 回退与旧整包路径都标注完整回复，不制造增量", async () => {
  const test = await setup((_, res) =>
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ choices: [{ message: { content: '{"reply":"完整"}' } }] })),
  );
  expect(await test.send()).toMatchObject({ kind: "ok" });
  test.options.stream = false;
  expect(await test.send()).toMatchObject({ kind: "ok" });
  expect(test.calls.map((c) => c.stream)).toEqual([true, undefined]);
  expect(test.options.onPhase.mock.calls).toEqual([["full"], ["full"]]);
  expect(test.options.onDelta).not.toHaveBeenCalled();
});

it("正文后连接重置保留中断信息，不重试", async () => {
  let disconnect!: () => void;
  const test = await setup((_, res) => {
    disconnect = () => res.destroy();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(chunk('{"reply":"尚未结束'));
  });
  const pending = test.send();
  await vi.waitFor(() => expect(test.options.onDelta).toHaveBeenCalled());
  disconnect();
  expect(await pending).toMatchObject({ kind: "error", visibleBody: true, retryable: false });
  expect(test.calls).toHaveLength(1);
  expect(test.slots.active).toBe(0);
});

it("客户端取消会关闭真实上游连接并释放并发槽", async () => {
  const closed = vi.fn();
  const test = await setup((_, res) => {
    res.once("close", closed);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(chunk('{"reply":"等待'));
  });
  const controller = new AbortController();
  await expect(
    requestAgentStream(config, messages, {
      signal: controller.signal,
      fetchImpl: test.fetchImpl,
      onDelta: () => controller.abort(),
    }),
  ).rejects.toMatchObject({ code: "LLM_ABORTED" });
  await vi.waitFor(() => {
    expect(closed).toHaveBeenCalledOnce();
    expect(test.slots.active).toBe(0);
  });
});

it("挂起的读取即使忽略 signal 也会超时并取消", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode('data: {"id":"r","seq":1,"kind":"reply.delta","text":"片段"}\n\n'));
    },
    cancel,
  });
  await expect(
    requestAgentStream({ ...config, timeoutMs: 40 }, messages, {
      fetchImpl: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    }),
  ).rejects.toMatchObject({ code: "LLM_UNAVAILABLE", details: { visibleBody: true } });
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(['{"reply":"未完成', '{"reply":"\\ud800"}', '{"reply":"合格"}{}', '{"reply":null}'])(
  "词法层拒绝不完整或不合法正文 %s",
  (raw) => {
    const parser = createReplyExtractor();
    parser.push(raw);
    expect(parser.finish().invalid).toBe(true);
  },
);

it("逐字拆分私有标签和标识符也不会提前发送", () => {
  const redact = createStreamingRedactor();
  const text = "正文，deviceName=桌面麦克风。<think>隐藏。仍隐藏</think>";
  const output = Array.from(text, (c) => redact.push(c)).join("") + redact.flush();
  expect(output).toBe("正文，[已隐藏]。[已隐藏]");
});
