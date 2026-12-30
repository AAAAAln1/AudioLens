/**
 * A01/A02/A03b/A04 端到端流式：增量词法、跨分片脱敏、受控事件、断流与半包处理。
 */
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSseParser } from "../../../src/core/agent/sse";
import { createReplyExtractor, hasDuplicateKeys } from "../../../src/core/agent/stream-json";
import { createStreamingRedactor, sanitizeText } from "../../../src/core/agent/redact";
import { parseAgentProtocol } from "../../../src/core/agent/protocol";
import { createOfflineAgentConfig, requestAgentStream, type AgentGatewayConfig } from "../../../src/core/llm/gateway";
import { createAgentGateway, type StoredModel } from "../../../scripts/agent-gateway";
import { AudioLensError } from "../../../src/core/errors";

const model = "custom:4a897ab3-a925-431a-8191-bb434d925aad";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

describe("流式 JSON 词法提取与跨分片脱敏", () => {
  it("仅解出顶层 reply 可确定前缀，处理转义、嵌套、Unicode 代理对与字段乱序", () => {
    const payload = JSON.stringify({
      plan: {
        mode: "tools",
        steps: [{ tool: "render_preview", args: { params: { "deEsser.rangeDb": -2 }, note: '} " { reply' } }],
      },
      goal: null,
      reply: '你好\n世界 "引号" \\u4f60 \u{1f600} 结束',
      extra: { reply: "内层不是顶层" },
    });
    // 还原为标准转义形式，确保 \u 转义也参与测试。
    const withEscapes = payload.replace("你", "\\u4f60").replace("\u{1f600}", "\\ud83d\\ude00");
    const extractor = createReplyExtractor();
    let emitted = "";
    for (const char of withEscapes) emitted += extractor.push(char);
    emitted += extractor.finish().text.slice(extractor.text.length);
    expect(extractor.finish().duplicate).toBe(false);
    expect(extractor.finish().invalid).toBe(false);
    expect(emitted).toBe('你好\n世界 "引号" \\u4f60 😀 结束');
    expect(emitted).not.toContain("render_preview");
    expect(extractor.text).toBe(emitted);
  });

  it("不完整转义在分片间等待；重复顶层 reply 与非法转义标记失效", () => {
    const extractor = createReplyExtractor();
    expect(extractor.push('{"reply":"A\\u4f')).toBe("A");
    expect(extractor.push("60B")).toBe("你B");
    expect(extractor.push("\\")).toBe("");
    expect(extractor.push("ud83d")).toBe("");
    expect(extractor.push("\\ude00C")).toBe("😀C");
    expect(extractor.push('"}')).toBe("");
    expect(extractor.finish().invalid).toBe(false);
    const duplicate = createReplyExtractor();
    duplicate.push('{"reply":"a","reply":"b"}');
    expect(duplicate.duplicate).toBe(true);
    expect(extractor.text).toBe(extractor.finish().text);
    const bad = createReplyExtractor();
    bad.push('{"reply":"\\q"}');
    expect(bad.invalid).toBe(true);
    expect(hasDuplicateKeys('{"a":{"x":1,"x":2}}')).toBe(true);
    expect(hasDuplicateKeys('{"a":{"x":1,"y":2},"b":[{"k":1}]}')).toBe(false);
    expect(hasDuplicateKeys("{bad")).toBe(false);
  });

  it("流式脱敏保留未决前缀：跨分片的路径与密钥不会泄露", () => {
    const redactor = createStreamingRedactor();
    let out = "";
    out += redactor.push("先看 C:\\Us");
    out += redactor.push("ers\\me\\song.wav 后面 ");
    out += redactor.push("token=sk-abc");
    out += redactor.push("def123456 好");
    out += redactor.flush();
    expect(out).not.toContain("Users");
    expect(out).not.toContain("song.wav");
    expect(out).not.toContain("sk-abcdef123456");
    expect(out).toContain("[路径]");
    expect(out).toContain("[已隐藏]");
    expect(sanitizeText("oc_sk_ABCDEF-123 ok")).toBe("[已隐藏] ok");
  });

  it("SSE 解析处理 CRLF、心跳注释、多行 data、同包多事件与拆分行结束符", () => {
    const events: { event: string | null; data: string }[] = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push(': 心跳\r\ndata: 第一行\r\ndata: 第二行\r\n\r\ndata: {"a":1}\n\ndata: 跨块\r');
    parser.push("\n\r\n");
    parser.finish();
    expect(events.map((event) => event.data)).toEqual(["第一行\n第二行", '{"a":1}', "跨块"]);
  });
});

function controlledSse() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  return {
    response,
    send(text: string | Uint8Array) {
      controller?.enqueue(typeof text === "string" ? encoder.encode(text) : text);
    },
    close() {
      controller?.close();
    },
    error() {
      controller?.error(new Error("upstream reset"));
    },
    cancelled: () => cancelled,
  };
}

function chatChunk(content: string, finish: string | null = null, extra: Record<string, unknown> = {}) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content, ...extra }, finish_reason: finish }] })}\n\n`;
}

function streamConfig(): AgentGatewayConfig {
  return { ...createOfflineAgentConfig(), enabled: true, model, timeoutMs: 5000, maxRetries: 0 };
}

const MESSAGES = [
  { role: "system" as const, content: "约束" },
  { role: "user" as const, content: "请求" },
];

async function startGateway(timeoutMs = 5000) {
  const send = vi.fn<typeof fetch>();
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
  if (!address || typeof address === "string") throw new Error("no port");
  const origin = `http://127.0.0.1:${address.port}`;
  const stored: StoredModel = {
    id: model,
    key: "sk-server-secret-123456",
    draft: {
      name: "test",
      modelId: "test-model",
      url: "https://example.invalid/v1/chat/completions",
      fullUrl: true,
      jsonMode: true,
      effort: "off",
    },
  };
  const gateway = createAgentGateway(origin, (id) => (id === model ? stored : undefined), send, timeoutMs);
  server.on("request", gateway.handle);
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(new URL(String(input), origin), {
      ...init,
      headers: { ...(init?.headers ?? {}), Origin: origin },
    })) as typeof fetch;
  return { origin, send, fetchImpl, stored };
}

describe("A01/A04 客户端流式与 JSON 回退", () => {
  it("按顺序校验 ID/seq，转发安全增量并只接受一个终帧", async () => {
    const sse = controlledSse();
    const deltas: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => sse.response);
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl,
      onDelta: (text) => deltas.push(text),
      now: () => 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    sse.send(`data: ${JSON.stringify({ id: "r1", seq: 1, kind: "phase", stage: "request" })}\n\n`);
    sse.send(`data: ${JSON.stringify({ id: "r1", seq: 2, kind: "reply.delta", text: "第一段" })}\n\n`);
    sse.send(`data: ${JSON.stringify({ id: "r1", seq: 3, kind: "final", content: '{"reply":"第一段完整"}' })}\n\n`);
    sse.close();
    const result = await pending;
    expect(deltas).toEqual(["第一段"]);
    expect(result).toMatchObject({ content: '{"reply":"第一段完整"}', fullReply: false, visibleBody: true });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ stream: true });
  });

  it("错误序号、重复终帧、断流无终帧与错误终帧都拒绝", async () => {
    const make = (events: string[], close = true) => {
      const sse = controlledSse();
      const pending = requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: async () => sse.response });
      for (const event of events) sse.send(event);
      if (close) sse.close();
      return pending;
    };
    await expect(
      make([
        `data: ${JSON.stringify({ id: "r1", seq: 1, kind: "reply.delta", text: "a" })}\n\n`,
        `data: ${JSON.stringify({ id: "r1", seq: 3, kind: "final", content: "{}" })}\n\n`,
      ]),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    await expect(
      make([
        `data: ${JSON.stringify({ id: "r1", seq: 1, kind: "final", content: "{}" })}\n\n`,
        `data: ${JSON.stringify({ id: "r1", seq: 2, kind: "final", content: "{}" })}\n\n`,
      ]),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    await expect(
      make([`data: ${JSON.stringify({ id: "r1", seq: 1, kind: "reply.delta", text: "半截" })}\n\n`]),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    await expect(
      make([`data: ${JSON.stringify({ id: "r1", seq: 1, kind: "error", code: "TIMEOUT" })}\n\n`]),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    // 不同 ID 混入。
    await expect(
      make([
        `data: ${JSON.stringify({ id: "r1", seq: 1, kind: "reply.delta", text: "a" })}\n\n`,
        `data: ${JSON.stringify({ id: "r2", seq: 2, kind: "final", content: "{}" })}\n\n`,
      ]),
    ).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
  });

  it("上游忽略流参数返回 JSON：整包读取并标明完整回复；明确拒绝流时返回可降级错误", async () => {
    const json = Response.json({ choices: [{ message: { role: "assistant", content: '{"reply":"完整回复"}' } }] });
    const result = await requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: async () => json });
    expect(result).toMatchObject({ content: '{"reply":"完整回复"}', fullReply: true, visibleBody: false });
    await expect(
      requestAgentStream(streamConfig(), MESSAGES, {
        fetchImpl: async () =>
          Response.json({ error: "AGENT_GATEWAY_406", code: "STREAM_UNSUPPORTED" }, { status: 406 }),
      }),
    ).rejects.toMatchObject({ code: "LLM_STREAM_UNSUPPORTED" });
  });
});

describe("A01/A02 真实网关流式转发", () => {
  it("上游分两段发送中文：首段在请求结束前到达客户端，终稿不重复、不出现 plan 与裸 JSON", async () => {
    const gateway = await startGateway();
    const sse = controlledSse();
    gateway.send.mockResolvedValueOnce(sse.response);
    let firstDelta!: () => void;
    const sawFirst = new Promise<void>((resolve) => {
      firstDelta = resolve;
    });
    const deltas: string[] = [];
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      onDelta: (text) => {
        deltas.push(text);
        firstDelta();
      },
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    const upstreamBody = JSON.parse(String(gateway.send.mock.calls[0]?.[1]?.body));
    expect(upstreamBody.stream).toBe(true);
    const full = '{"reply":"先看看这段齿音。两版只改力度。"}';
    const cut = full.indexOf("两版");
    sse.send(chatChunk(full.slice(0, cut)));
    await sawFirst;
    // 上游还没有结束，首段已经可见。
    expect(deltas.join("")).toContain("先看看");
    expect(gateway.send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    sse.send(chatChunk(full.slice(cut), "stop"));
    sse.send("data: [DONE]\n\n");
    sse.close();
    const result = await pending;
    expect(JSON.parse(result.content)).toEqual({ reply: "先看看这段齿音。两版只改力度。" });
    const parsed = parseAgentProtocol(result.content);
    expect(parsed.ok).toBe(true);
    expect(deltas.join("")).not.toContain('{"reply"');
    expect(deltas.join("")).not.toContain("plan");
  });

  it("跨块 UTF-8、心跳、空 delta、私有推理字段与终包 usage 正确处理且不泄露推理", async () => {
    const gateway = await startGateway();
    const sse = controlledSse();
    gateway.send.mockResolvedValueOnce(sse.response);
    const deltas: string[] = [];
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      onDelta: (text) => deltas.push(text),
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    const encoder = new TextEncoder();
    const json = JSON.stringify({ reply: "中文😀完成" });
    const first = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: json.slice(0, 5), reasoning_content: "私有思维" }, finish_reason: null }] })}\r\n\r\n`;
    const bytes = encoder.encode(first);
    // 在 UTF-8 多字节字符中间切开。
    const cutAt = bytes.indexOf(0xe4) + 1;
    sse.send(bytes.slice(0, cutAt));
    sse.send(bytes.slice(cutAt));
    sse.send(": keepalive\r\n\r\n");
    sse.send(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: null }] })}\r\n\r\n`,
    );
    sse.send(chatChunk(json.slice(5), null, { reasoning_content: "仍是私有" }));
    sse.send(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { total_tokens: 9 } })}\r\n\r\n`,
    );
    sse.send("data: [DONE]\r\n\r\n");
    sse.close();
    const result = await pending;
    expect(JSON.parse(result.content)).toEqual({ reply: "中文😀完成" });
    expect(deltas.join("")).toBe("中文😀完成");
    expect(deltas.join("")).not.toContain("私有");
  });

  it("截断 length、断流未完成、内容超长与重复顶层键都拒绝执行", async () => {
    const gateway = await startGateway();
    // length
    const truncated = controlledSse();
    gateway.send.mockResolvedValueOnce(truncated.response);
    const pending1 = requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: gateway.fetchImpl });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    truncated.send(chatChunk('{"reply":"半', "length"));
    truncated.close();
    await expect(pending1).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    // 断流无 finish_reason
    const broken = controlledSse();
    gateway.send.mockResolvedValueOnce(broken.response);
    const pending2 = requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: gateway.fetchImpl });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(2));
    broken.send(chatChunk('{"reply":"半截"}', null));
    broken.close();
    await expect(pending2).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    // 重复顶层 reply 键
    const duplicate = controlledSse();
    gateway.send.mockResolvedValueOnce(duplicate.response);
    const pending3 = requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: gateway.fetchImpl });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(3));
    duplicate.send(chatChunk('{"reply":"a","reply":"b"}', "stop"));
    duplicate.close();
    await expect(pending3).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
    // 内容超过 20000 字符
    const huge = controlledSse();
    gateway.send.mockResolvedValueOnce(huge.response);
    const pending4 = requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: gateway.fetchImpl });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(4));
    huge.send(chatChunk(`{"reply":"${"长".repeat(20050)}"}`, "stop"));
    huge.close();
    await expect(pending4).rejects.toMatchObject({ code: "LLM_RESPONSE_INVALID" });
  });

  it("跨分片敏感路径与密钥不出现在增量或终稿；上游 JSON 回退仍可读取", async () => {
    const gateway = await startGateway();
    const sse = controlledSse();
    gateway.send.mockResolvedValueOnce(sse.response);
    const deltas: string[] = [];
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      onDelta: (text) => deltas.push(text),
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    const secret = "sk-abcdef123456";
    const body = JSON.stringify({ reply: `看 C:\\Users\\me\\私密.wav 里 token=${secret} 的问题` });
    const mid = body.indexOf("Users") + 2;
    sse.send(chatChunk(body.slice(0, mid)));
    sse.send(chatChunk(body.slice(mid), "stop"));
    sse.close();
    const result = await pending;
    const all = deltas.join("") + result.content;
    expect(all).not.toContain("Users");
    expect(all).not.toContain(secret);
    expect(JSON.parse(result.content).reply).toContain("[路径]");
    expect(JSON.parse(result.content).reply).toContain("[已隐藏]");
    // 上游忽略流参数返回 JSON。
    gateway.send.mockResolvedValueOnce(
      Response.json({ choices: [{ message: { content: '{"reply":"整包回复"}' }, finish_reason: "stop" }] }),
    );
    const fallback = await requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: gateway.fetchImpl });
    expect(fallback).toMatchObject({ content: '{"reply":"整包回复"}', fullReply: true });
  });

  it("无 Accept 拒绝流请求；客户端断开中止上游并释放并发槽", async () => {
    const gateway = await startGateway();
    const direct = await fetch(`${gateway.origin}/api/agent`, {
      method: "POST",
      headers: { Origin: gateway.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: MESSAGES, stream: true }),
    });
    expect(direct.status).toBe(406);
    expect(await direct.json()).toMatchObject({ code: "STREAM_UNSUPPORTED" });

    const first = controlledSse();
    gateway.send.mockResolvedValueOnce(first.response);
    const controller = new AbortController();
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "LLM_ABORTED" });
    await vi.waitFor(() => {
      const signal = gateway.send.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(true);
    });
    // 第二次请求必须仍能与后续请求并行（并发槽已释放）。
    const second = controlledSse();
    gateway.send.mockResolvedValueOnce(second.response);
    const ok = requestAgentStream(streamConfig(), MESSAGES, { fetchImpl: gateway.fetchImpl });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(2));
    second.send(chatChunk('{"reply":"恢复"}', "stop"));
    second.close();
    const result = await ok;
    expect(JSON.parse(result.content).reply).toBe("恢复");
  });

  it("模型直接流式输出自然语言建议：封装为仅 reply 的安全协议，零 plan 零工具指令", async () => {
    const gateway = await startGateway();
    const sse = controlledSse();
    gateway.send.mockResolvedValueOnce(sse.response);
    const deltas: string[] = [];
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      onDelta: (text) => deltas.push(text),
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    sse.send(chatChunk("这通常不是猛加插件，而是"));
    sse.send(chatChunk("低频层次问题。不要把文件 C:\\Users\\a.wav 泄露。"));
    sse.send(chatChunk("", "stop"));
    sse.close();
    const result = await pending;
    const parsed = parseAgentProtocol(result.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.plan).toBeNull();
      expect(parsed.value.reply).toBe(deltas.join(""));
    }
    expect(JSON.stringify(result.content)).not.toContain("Users");
    expect(deltas.join("")).toContain("低频层次问题");
  });

  it("跨分片 Markdown json 围栏中的工具计划：剥离围栏后按原协议解析", async () => {
    const gateway = await startGateway();
    const sse = controlledSse();
    gateway.send.mockResolvedValueOnce(sse.response);
    const deltas: string[] = [];
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      onDelta: (text) => deltas.push(text),
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    const inner = JSON.stringify({
      reply: "给你两版对比",
      plan: {
        mode: "tools",
        steps: [
          { tool: "render_preview", args: { present: true, variants: [{ params: { "transient.enabled": true } }] } },
        ],
      },
    });
    sse.send(chatChunk("```json\n" + inner.slice(0, 31)));
    sse.send(chatChunk(inner.slice(31) + "\n```"));
    sse.send(chatChunk("", "stop"));
    sse.close();
    const result = await pending;
    expect(JSON.parse(result.content)).toMatchObject({ reply: "给你两版对比" });
    const parsed = parseAgentProtocol(result.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.plan?.steps[0]?.tool).toBe("render_preview");
    expect(deltas.join("")).toBe("给你两版对比");
  });

  it("客户端在 JSON 回退场景之外不伪造进度；错误码仅白名单", async () => {
    const gateway = await startGateway();
    const sse = controlledSse();
    gateway.send.mockResolvedValueOnce(sse.response);
    const deltas: string[] = [];
    const pending = requestAgentStream(streamConfig(), MESSAGES, {
      fetchImpl: gateway.fetchImpl,
      onDelta: (text) => deltas.push(text),
    });
    await vi.waitFor(() => expect(gateway.send).toHaveBeenCalledTimes(1));
    sse.send(chatChunk('{"reply":"ok"}', "length"));
    sse.close();
    await expect(pending).rejects.toBeInstanceOf(AudioLensError);
    expect(deltas.length).toBeLessThanOrEqual(1);
  });
});
