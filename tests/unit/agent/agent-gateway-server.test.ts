import { once } from "node:events";
import { createServer, request, type OutgoingHttpHeaders } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentGateway, type StoredModel } from "../../../scripts/agent-gateway";

const model = "custom:4a897ab3-a925-431a-8191-bb434d925aad";
const upstreamModel = "deepseek-v4.1-flash";
const goKey = "oc_sk_FAKE_go";
const messages = [
  { role: "system", content: "测试规则" },
  { role: "user", content: "测试请求" },
];
const payload = JSON.stringify({ model, messages });
const completion = (content: unknown) => ({ choices: [{ message: { content } }] });
const reply = (content: unknown = "{}") => Response.json(completion(content));
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

// 仅客户端到网关走回环 HTTP。上游 URL 只作为断言数据，绝不传给真实 fetch。
async function start(timeoutMs = 3000) {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => reply());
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
  if (!address || typeof address === "string") throw new Error("没有本地端口");
  const origin = `http://127.0.0.1:${address.port}`;
  const stored: StoredModel = {
    id: model,
    key: goKey,
    draft: {
      name: "Go",
      modelId: upstreamModel,
      url: "https://opencode.ai/inference/go/openai/v1/chat/completions",
      fullUrl: true,
      jsonMode: true,
      effort: "off",
    },
  };
  const gateway = createAgentGateway(origin, (id) => (id === model ? stored : undefined), send, timeoutMs);
  server.on("request", gateway.handle);

  function post(
    body: string | string[] = payload,
    headers: OutgoingHttpHeaders = {},
    method = "POST",
    signal?: AbortSignal,
  ) {
    return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
      const req = request(`${origin}/api/agent`, {
        method,
        signal,
        agent: false,
        headers: { origin, "content-type": "application/json; charset=utf-8", ...headers },
      });
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("本地请求超时")));
      req.on("response", async (res) => {
        try {
          let text = "";
          res.setEncoding("utf8");
          for await (const chunk of res) text += chunk;
          expect(res.headers["cache-control"]).toBe("no-store");
          expect(res.headers["content-type"]).toBe("application/json");
          const status = res.statusCode!;
          const data = JSON.parse(text);
          if (status !== 200) {
            const extra = status === 422 && data.code !== undefined ? { code: "TRUNCATED" } : {};
            expect(data).toEqual({ error: `AGENT_GATEWAY_${status}`, ...extra });
          }
          resolve({ status, data });
        } catch (error) {
          reject(error);
        }
      });
      if (Array.isArray(body)) {
        for (const chunk of body) req.write(chunk);
        req.end();
      } else req.end(body);
    });
  }
  return { origin, post, send, stored };
}

describe("脚本网关模型与隐私", () => {
  it("同一网关复用会话标识，不同实例独立", async () => {
    const first = await start();
    const second = await start();
    await Promise.all([first.post(), first.post(), second.post()]);
    const sessions = ({ send }: typeof first) =>
      send.mock.calls.map(([, init]) => new Headers(init?.headers).get("x-opencode-session"));
    const [a, b] = sessions(first);
    expect(a).toBeTruthy();
    expect(a).toBe(b);
    expect(a).not.toBe(sessions(second)[0]);
  });

  it("目录决定上游模型、密钥和参数，响应只返回目录 ID", async () => {
    const { post, send } = await start();
    send.mockResolvedValueOnce(Response.json({ ...completion("答复"), usage: 50, extra: "内部信息" }));
    const body = JSON.stringify({
      model,
      messages: messages.map((message) => ({ ...message, audio: "私有音频" })),
      url: "http://127.0.0.1:1",
      max_tokens: 99999,
      temperature: 1,
      stream: true,
    });
    const result = await post(body, { authorization: "Bearer fake-client", cookie: "fake=1" });
    expect(result).toEqual({
      status: 200,
      data: { model, choices: [{ message: { role: "assistant", content: "答复" } }] },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": "AudioLens/1.0",
      "x-opencode-session": expect.stringMatching(/^[a-f0-9-]{36}$/),
      Authorization: `Bearer ${goKey}`,
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: upstreamModel,
      messages,
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 2048,
      thinking: { type: "disabled" },
    });
  });

  it.each(["off", "low", "high", "max"])("Flash 传递思考强度 %s", async (reasoningEffort) => {
    const { send, post } = await start();
    const data = await post(JSON.stringify({ model, reasoningEffort, messages }));
    expect(data.status).toBe(200);
    const body = JSON.parse(String(send.mock.calls[0]![1]?.body));
    expect(body.thinking.type).toBe(reasoningEffort === "off" ? "disabled" : "enabled");
    expect(body.reasoning_effort).toBe(reasoningEffort === "off" ? undefined : reasoningEffort);
    expect(body.max_tokens).toBe(reasoningEffort === "off" ? 2048 : reasoningEffort === "max" ? 8192 : 4096);
  });

  it.each(["medium", "xhigh", "invalid", null, 1, "constructor"])("拒绝非法思考档位 %s", async (reasoningEffort) => {
    const { post, send } = await start();
    expect((await post(JSON.stringify({ model, messages, reasoningEffort }))).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("未指定档位时也检查目录中的 Pro 默认值", async () => {
    const { post, send, stored } = await start();
    stored.draft.modelId = "deepseek-v4-pro";
    stored.draft.effort = "low";
    expect((await post()).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([999, 1000.5, 600001, null, "600000"])("拒绝非法 timeoutMs %s", async (timeoutMs) => {
    const { post, send } = await start();
    expect((await post(JSON.stringify({ model, messages, timeoutMs }))).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([1000, 600000])("timeoutMs %i 覆盖默认期限且不转发", async (timeoutMs) => {
    const { post, send } = await start(80);
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      expect((await post(JSON.stringify({ model, messages, timeoutMs }))).status).toBe(200);
      expect(timer).toHaveBeenCalledWith(expect.any(Function), timeoutMs);
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).not.toHaveProperty("timeoutMs");
    } finally {
      timer.mockRestore();
    }
  });

  it("600000ms 请求可跨过网关默认期限，下一次请求仍使用原期限", async () => {
    const { post, send } = await start(100);
    send.mockImplementation(async (_, init) => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      init!.signal!.throwIfAborted();
      return reply();
    });
    expect((await post(JSON.stringify({ model, messages, timeoutMs: 600000 }))).status).toBe(200);
    expect((await post()).status).toBe(504);
  });

  it("阻止上游在内容中回显模拟密钥", async () => {
    const { post, send } = await start();
    send.mockResolvedValueOnce(reply(`前缀 ${goKey} 后缀`));
    expect((await post()).status).toBe(502);
  });

  it("不将用户误粘贴的凭据作为提示词发送", async () => {
    const { post, send } = await start();
    expect((await post(payload.replace("测试请求", goKey))).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("脚本网关 HTTP 与请求格式", () => {
  it.each([
    ["PUT", {}, 405],
    ["POST", { origin: "null" }, 403],
    ["POST", { host: "127.0.0.1:1" }, 403],
    ["POST", { "content-type": "text/plain" }, 415],
  ] as const)("%s %j 返回 %i", async (method, headers, status) => {
    const { post, send } = await start();
    expect((await post(payload, headers, method)).status).toBe(status);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["非法 JSON", "{"],
    ["上游模型名", JSON.stringify({ model: upstreamModel, messages })],
    ["未知目录 ID", JSON.stringify({ model: model.slice(0, -1) + "e", messages })],
    ["消息非数组", null],
    ["单条", messages.slice(1)],
    ["重复系统", [...messages, ...messages]],
    ["连续用户", [...messages, messages[1], messages[1]]],
    ["缺少首轮用户", [messages[0], ...Array(2).fill({ role: "assistant", content: "x" }), messages[1]]],
    ["助手结尾", [...messages, { role: "assistant", content: "x" }]],
    ["首条非系统", [messages[1], messages[1]]],
    ["末条非用户", [messages[0], messages[0]]],
    ["未知角色", [messages[0], { role: "tool", content: "x" }, messages[1]]],
    ["空白内容", [messages[0], { role: "user", content: " \n" }]],
    ["非文本", [messages[0], { role: "user", content: [] }]],
  ])("拒绝%s且不调用上游", async (_, input) => {
    const { post, send } = await start();
    const body = typeof input === "string" ? input : JSON.stringify({ model, messages: input });
    expect((await post(body)).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("按顺序转发 16 条交替消息，超出一轮则拒绝", async () => {
    const { post, send } = await start();
    const pair = [{ role: "assistant", content: "x" }, messages[1]];
    const history = [...messages, ...Array(7).fill(pair).flat()];
    expect((await post(JSON.stringify({ model, messages: history }))).status).toBe(200);
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).messages).toEqual(history);
    expect((await post(JSON.stringify({ model, messages: [...history, ...pair] }))).status).toBe(400);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([null, `部分回复 ${goKey}`, "{}"])("截断优先于正文校验且只返回固定错误码 %s", async (content) => {
    const { post, send } = await start();
    send.mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: "length", message: { content } }] }));
    expect(await post()).toEqual({ status: 422, data: { error: "AGENT_GATEWAY_422", code: "TRUNCATED" } });
  });

  it.each([
    [400, { code: "context_length_exceeded" }, 413],
    [422, { type: "context_length_exceeded" }, 413],
    [400, { code: "other" }, 400],
    [422, { code: "TRUNCATED" }, 422],
  ] as const)("上游 %i 仅按结构化标识 %j 分类", async (status, fields, expected) => {
    const { post, send } = await start();
    const error = { ...fields, message: `context_length_exceeded ${goKey}` };
    send.mockResolvedValueOnce(Response.json({ error }, { status }));
    expect(await post()).toEqual({ status: expected, data: { error: `AGENT_GATEWAY_${expected}` } });
  });

  it.each([
    [400, 400],
    [401, 401],
    [403, 403],
    [404, 404],
    [413, 413],
    [429, 429],
    [408, 502],
    [500, 502],
    [503, 502],
  ])("上游 %i 映射为 %i，取消错误流并隐藏详情", async (status, expected) => {
    const { post, send } = await start();
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(65537)),
      cancel,
    });
    send.mockResolvedValueOnce(new Response(stream, { status }));
    expect((await post()).status).toBe(expected);
    expect(cancel).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it("上游连接异常隐藏内部错误", async () => {
    const { post, send } = await start();
    send.mockRejectedValueOnce(new Error("模拟内部错误"));
    expect((await post()).status).toBe(502);
  });

  it.each([
    ["无正文", () => new Response(null, { status: 204 })],
    ["非法 JSON", () => new Response("{")],
    ["缺少 choices", () => Response.json({})],
    ["非字符串", () => reply(42)],
    ["空白", () => reply(" \n")],
    ["超过 20000 字符", () => reply("字".repeat(20001))],
  ] as const)("上游%s返回 502", async (_, response) => {
    const { post, send } = await start();
    send.mockResolvedValueOnce(response());
    expect((await post()).status).toBe(502);
  });
});

describe("脚本网关流量与并发", () => {
  it("未接收完正文的本地请求超时并释放名额", async () => {
    const { origin, post, send } = await start(120);
    const stalled = async () => {
      const req = request(`${origin}/api/agent`, {
        method: "POST",
        headers: { origin, "content-type": "application/json", "content-length": 100 },
        agent: false,
      });
      const response = once(req, "response");
      req.write("{");
      const [res] = await response;
      res.resume();
      await once(res, "end");
      req.destroy();
      return res.statusCode;
    };
    expect(await Promise.all([stalled(), stalled()])).toEqual([408, 408]);
    expect(send).not.toHaveBeenCalled();
    expect((await post()).status).toBe(200);
  });

  it("客户端断开时中止正在进行的上游请求", async () => {
    const { post, send } = await start();
    const client = new AbortController();
    const stopped = vi.fn();
    send.mockImplementationOnce(async (_, init) => {
      const signal = init!.signal!;
      const aborted = once(signal, "abort");
      client.abort();
      await aborted;
      stopped();
      throw signal.reason;
    });
    await expect(post(payload, {}, "POST", client.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
  });

  it("已收到上游响应头但正文读取超时返回 504", async () => {
    const { post, send } = await start(80);
    send.mockImplementationOnce(async (_, init) => {
      const signal = init!.signal!;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("{"));
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        }),
      );
    });
    expect((await post()).status).toBe(504);
  });

  it("按 UTF-8 字节限制 64 KiB，覆盖声明长度与分块传输", async () => {
    const { post, send } = await start();
    const limit = payload + " ".repeat(65536 - Buffer.byteLength(payload));
    expect((await post(limit)).status).toBe(200);
    expect((await post(limit + " ")).status).toBe(413);
    expect((await post([limit, " "])).status).toBe(413);
    expect(send).toHaveBeenCalledOnce();
  });

  it("接受 128 KiB 和 20000 字符边界，多一字节即取消上游读取", async () => {
    const { post, send } = await start();
    const text = JSON.stringify(completion("字".repeat(20000)));
    const limit = Buffer.from(text + " ".repeat(131072 - Buffer.byteLength(text)));
    send.mockResolvedValueOnce(new Response(limit));
    expect((await post()).status).toBe(200);
    const cancel = vi.fn();
    send.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(limit);
            controller.enqueue(Buffer.from(" "));
          },
          cancel,
        }),
      ),
    );
    expect((await post()).status).toBe(502);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("上游超时触发中止并返回 504，随后可继续请求", async () => {
    const { post, send } = await start(80);
    send.mockImplementationOnce(async (_, init) => {
      const signal = init!.signal!;
      signal.throwIfAborted();
      await once(signal, "abort");
      throw signal.reason;
    });
    expect((await post()).status).toBe(504);
    expect(send.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect((await post()).status).toBe(200);
  });

  it("两个在途请求占满名额，第三个被拒绝，释放后恢复", async () => {
    const { post, send } = await start();
    // 等两个请求都进入模拟上游后再发第三个，避免依赖调度顺序。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = async () => {
      await gate;
      return reply();
    };
    send.mockImplementationOnce(hold).mockImplementationOnce(hold);
    const pending = Promise.all([post(), post()]);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect((await post()).status).toBe(429);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await pending;
    }
    expect((await pending).map((result) => result.status)).toEqual([200, 200]);
    expect((await post()).status).toBe(200);
  });
});
