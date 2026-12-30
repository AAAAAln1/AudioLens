import { describe, expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { createOfflineAgentConfig } from "../../../src/core/llm/gateway";
import { createDefaultState } from "../../../src/core/params/defaults";
import { studioFixture } from "./studio-transaction-fixture";

function completion(payload: unknown) {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }] }),
  );
}

const model = "custom:11111111-2222-4333-8444-555555555555";

function setup(enabled = true, maxTurns = 4) {
  const fetchImpl = vi.fn<typeof fetch>();
  let studio: Awaited<ReturnType<typeof studioFixture>> | undefined;
  async function publish() {
    studio = await studioFixture({ inputLufs: -24, published: true });
  }
  const host = {
    getMeasurement: vi.fn(() => studio?.deps.getMeasurement() ?? null),
    getDiagnosis: vi.fn(() => null),
    getFileName: vi.fn(() => "private.wav"),
    applyParams: vi.fn<() => Promise<never>>(),
    restoreParams: vi.fn(),
    exportAudio: vi.fn(),
    invalidateResult: vi.fn(),
  };
  const agent = useAgent({
    ...host,
    fetchImpl,
    gateway: {
      ...createOfflineAgentConfig(),
      enabled,
      endpoint: "/api/agent",
      model: enabled ? model : "",
      maxTurns,
      maxRetries: 0,
    },
    chain: "product",
    getParams: () => studio?.getParams() ?? createDefaultState(),
    getResultFingerprint: () => studio?.deps.getResultFingerprint() ?? null,
    canExport: () => studio?.deps.canExport() ?? false,
  });
  function expectNoActions() {
    for (const spy of Object.values(host)) expect(spy).not.toHaveBeenCalled();
    expect(agent.pending.value).toBeNull();
    expect(agent.goal.value).toBeNull();
    expect(agent.approvals.value).toEqual([]);
    expect(agent.transactions.value).toEqual([]);
    expect(agent.toolCards.value).toEqual([]);
    expect(agent.busy.value).toBe(false);
  }
  return { agent, fetchImpl, expectNoActions, publish, host };
}

const exportPlan = {
  mode: "confirm",
  steps: [
    {
      stepId: "export",
      tool: "export_audio",
      args: { artifactId: "current", format: "wav", approvalToken: "pending" },
      reason: "导出",
      requiresApproval: true,
    },
  ],
};

describe("无音频只读咨询", () => {
  it("技能指令也实际请求网关，只发送中文咨询指令和用户问题", async () => {
    const { agent, fetchImpl, expectNoActions } = setup();
    fetchImpl.mockResolvedValueOnce(completion({ reply: "先了解底噪。" }));
    await agent.submit("  帮我降噪  ", true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("/api/agent");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(model);
    expect(body.messages).toEqual([
      { role: "system", content: expect.stringMatching(/未导入音频.*中文.*只读/) },
      // 上游可能丢弃 system 消息，只读咨询的约束同时复述在用户消息里。
      { role: "user", content: expect.stringContaining("帮我降噪") },
    ]);
    expect(body.messages[1].content).toContain('只返回 JSON 对象 {"reply":"中文回答"}');
    expect(agent.session.value.messages.map((m) => m.text)).toEqual(["帮我降噪", "先了解底噪。"]);
    expect(agent.mode.value).toBe("online");
    expectNoActions();
  });

  it("丢弃目标和直接执行计划", async () => {
    const { agent, fetchImpl, expectNoActions } = setup();
    fetchImpl.mockResolvedValueOnce(
      completion({
        reply: "建议先测量响度。",
        goal: {
          type: "loudness",
          target: { lufs: -14, truePeakDbtp: -1 },
          tolerance: { lufs: 0.3, truePeakDbtp: 0.1 },
          constraints: ["no_clipping", "no_nan"],
          measurable: true,
        },
        plan: {
          mode: "direct",
          steps: [
            {
              stepId: "adjust",
              tool: "apply_params",
              args: { params: { "loudness.targetLufs": -14 } },
              reason: "调整响度",
              requiresApproval: false,
            },
          ],
        },
      }),
    );
    await agent.submit("把响度调到 -14 LUFS", true);
    expect(agent.session.value.messages.at(-1)?.text).toBe("建议先测量响度。");
    expectNoActions();
  });

  it("只读请求不创建审批，下一轮显式 false 恢复原流程", async () => {
    const { agent, fetchImpl, expectNoActions, publish, host } = setup();
    fetchImpl.mockImplementation(async () => completion({ reply: "导出需要音频。", plan: exportPlan }));
    await agent.submit("导出音频", true);
    expect(agent.session.value.messages.at(-1)?.text).toBe("导出需要音频。");
    expectNoActions();
    await publish();
    await agent.submit("导出音频", true);
    expectNoActions();
    await agent.submit("导出音频", false);
    expect(agent.approvals.value).toHaveLength(1);
    expect(host.exportAudio).not.toHaveBeenCalled();
  });

  it.each([0, 4])("离线仅提示，不运行本地模板，轮数预算 %i", async (maxTurns) => {
    const { agent, fetchImpl, expectNoActions } = setup(false, maxTurns);
    await agent.submit("把响度调到 -14 LUFS", true);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(agent.session.value.messages.at(-1)?.text).toContain("离线");
    expect(agent.mode.value).toBe("offline");
    expectNoActions();
  });

  it("网关失败不降级执行", async () => {
    const { agent, fetchImpl, expectNoActions } = setup();
    fetchImpl.mockRejectedValue(new Error("网络中断"));
    await agent.submit("把响度调到 -14 LUFS", true);
    expect(agent.mode.value).toBe("degraded");
    expect(agent.error.value).toBeTruthy();
    expect(agent.session.value.messages.at(-1)?.text).toContain("未执行");
    expectNoActions();
  });

  it.each([401, 403, 404, 429])("网关返回 %i 时显示可操作的原因，不回显上游错误正文", async (status) => {
    const { agent, fetchImpl, expectNoActions } = setup();
    fetchImpl.mockResolvedValueOnce(new Response("private upstream details", { status }));
    await agent.submit("什么是响度？", true);
    const reply = agent.session.value.messages.at(-1)?.text;
    expect(reply).toContain(String(status));
    expect(reply).not.toContain("private");
    expectNoActions();
  });

  it("停止后忽略迟到回复", async () => {
    const { agent, fetchImpl, expectNoActions } = setup();
    fetchImpl.mockResolvedValueOnce(completion({ reply: "迟到回复" }));
    const request = agent.submit("什么是响度？", true);
    expect(agent.busy.value).toBe(true);
    agent.stop();
    await request;
    expect(agent.session.value.messages.at(-1)?.text).toContain("已停止");
    expectNoActions();
  });
});
