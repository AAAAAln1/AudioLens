import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { onlineReport } from "../../../scripts/check-agent";

const model = "custom:11111111-1111-4111-8111-111111111111";
const other = "custom:22222222-2222-4222-8222-222222222222";
const args = ["--model", model];
const profile = {
  id: model,
  url: "http://localhost:9000",
  fullUrl: false,
  modelId: "PRIVATE",
  effort: "medium",
  hasKey: false,
};
const catalog = () => Response.json({ models: [{ ...profile, id: other }, profile] });
const advice = "复测解码后的真峰值，留出余量。";
const send = vi.fn<typeof fetch>();

function completion(reply: string, selected = model) {
  const content = JSON.stringify({ reply });
  return Response.json({ model: selected, choices: [{ message: { role: "assistant", content } }] });
}

beforeEach(() => {
  vi.stubGlobal("fetch", send.mockReset());
});

afterEach(() => vi.unstubAllGlobals());

it("只访问指定回环端口，按序通过真实 Agent 提交只读问题，结果不含正文", async () => {
  send.mockResolvedValueOnce(catalog()).mockImplementation(async () => completion(advice));
  const result = await onlineReport(true, ["--port", "5198", ...args]);
  const origin = "http://127.0.0.1:5198";
  const efforts = ["off", "low", "medium", "high", "xhigh", "max"];
  expect(send).toHaveBeenCalledTimes(1 + efforts.length);
  expect(send.mock.calls[0]).toMatchObject([
    `${origin}/api/agent/models`,
    {
      method: "POST",
      redirect: "error",
      headers: { Origin: origin },
      body: JSON.stringify({ action: "list" }),
    },
  ]);
  send.mock.calls.slice(1).forEach(([url, init], index) => {
    expect(url).toBe(`${origin}/api/agent`);
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Origin: origin } });
    expect(new Headers(init?.headers).get("Accept")).toBe("text/event-stream");
    const request = JSON.parse(String(init?.body));
    expect(request).toMatchObject({ model, reasoningEffort: efforts[index], stream: true });
    expect(request.messages.at(-1).content).toContain("为什么要在重采样后复测真峰值");
    expect(JSON.stringify(request)).not.toMatch(/PRIVATE|localhost|approvalToken|\.wav/);
  });
  expect(result).toMatchObject({
    pass: true,
    checks: efforts.map((reasoningEffort) => ({
      reasoningEffort,
      pass: true,
      statuses: [200],
      mode: "online",
      readOnly: true,
      localReply: true,
      advice: true,
    })),
  });
  expect(JSON.stringify(result)).not.toMatch(/复测解码|做母带|编码余量|PRIVATE|localhost/);
});

it.each([false, true])("未明确指定唯一合法标识时不访问目录 all=%s", async (all) => {
  for (const invalid of [[], ["--model=PRIVATE"], ["--model=custom:bad"], [...args, ...args], [...args, "--unknown"]]) {
    expect(await onlineReport(all, invalid)).toMatchObject({ pass: false });
  }
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])("不回退到其他已登记模型 all=%s", async (all) => {
  send.mockResolvedValueOnce(Response.json({ models: [{ ...profile, id: other }] }));
  expect(await onlineReport(all, args)).toEqual({ pass: false, error: "MODEL_NOT_REGISTERED" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4175/api/agent/models");
});

it.each([
  new Response("PRIVATE", { status: 403 }),
  Response.json({ models: null }),
  Response.json({ models: [profile, profile] }),
  Response.json({ models: [{ ...profile, effort: "PRIVATE" }] }),
])("目录不可用、登记不唯一或档位无效时停止联测 %#", async (response) => {
  send.mockResolvedValueOnce(response);
  const result = await onlineReport(true, args);
  expect(result.pass).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});

it.each(["0", "65536", "4175/path", "4175@remote", "1.2", "", "-1"])("拒绝非法端口 %s", async (port) => {
  expect(await onlineReport(true, [...args, `--port=${port}`])).toEqual({ pass: false, error: "INVALID_LOCAL_PORT" });
  expect(send).not.toHaveBeenCalled();
});

it("英文、网关错误、网络异常均不算通过，最后一档仍执行，错误正文不外泄", async () => {
  send.mockResolvedValueOnce(catalog()).mockImplementation(async (_, init) => {
    switch (JSON.parse(String(init?.body)).reasoningEffort) {
      case "off":
        return completion("PRIVATE English only");
      case "low":
        return new Response("PRIVATE", { status: 403 });
      case "high":
        throw new Error("PRIVATE");
      default:
        return completion(advice);
    }
  });
  const result = await onlineReport(true, [...args, "--port=5173"]);
  expect(result).toMatchObject({
    pass: false,
    checks: [
      { pass: false },
      { pass: false, statuses: [403] },
      { pass: true },
      { pass: false },
      { pass: true },
      { pass: true },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|复测解码/);
});

it.each([false, true])("拒绝响应模型与所选标识不符的中文建议 all=%s", async (all) => {
  send.mockResolvedValueOnce(catalog()).mockImplementation(async () => completion(advice, other));
  expect(await onlineReport(all, args)).toMatchObject({ pass: false });
});

it("单次联测使用指定记录的档位，允许已登记的无密钥本机模型", async () => {
  send.mockResolvedValueOnce(catalog()).mockResolvedValueOnce(completion(advice));
  expect(await onlineReport(false, [`--model=${model}`])).toMatchObject({ pass: true, model });
  expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toMatchObject({ model, reasoningEffort: "medium" });
  expect(send).toHaveBeenCalledTimes(2);
});
