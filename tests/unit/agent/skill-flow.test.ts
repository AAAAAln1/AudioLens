import { describe, expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { createOfflineAgentConfig } from "../../../src/core/llm/gateway";
import type { ParamState } from "../../../src/core/params/types";
import { studioFixture } from "./studio-transaction-fixture";

const request = "按广播标准调整节目响度";
const advice = "请对比旁白与背景音乐的平衡。";
const fileName = "private-take-7391.wav";
const patch = {
  "loudness.preserveInput": false,
  "loudness.enabled": true,
  "loudness.normalize": true,
  "loudness.targetLufs": -23,
  "loudness.targetTruePeakDbtp": -1.5,
  "loudness.lraProtection": false,
};
function response(payload: object) {
  return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(payload) } }] });
}
function values(state: ParamState) {
  return Object.fromEntries(Object.entries(state).map(([key, entry]) => [key, entry.value]));
}
async function setup(enabled = true) {
  const host = await studioFixture();
  const getScope = vi.fn(host.deps.getScope);
  const fetchImpl = vi.fn<typeof fetch>(async () => response({ reply: advice }));
  const exportAudio = vi.fn();
  const agent = useAgent({
    ...host.deps,
    getFileName: () => fileName,
    getScope,
    exportAudio,
    fetchImpl,
    gateway: {
      ...createOfflineAgentConfig(),
      enabled,
      endpoint: "/api/agent",
      model: enabled ? "custom:11111111-2222-4333-8444-555555555555" : "",
      timeoutMs: 2000,
      maxRetries: 0,
      maxTurns: 4,
      maxToolCalls: 8,
      maxIterations: 3,
    },
  });
  const messages = () => agent.session.value.messages.map((m) => m.text).join("\n");
  function expectUnchanged() {
    host.expectUnchanged(agent);
    expect(exportAudio).not.toHaveBeenCalled();
  }
  function preview() {
    expectUnchanged();
    const candidate = host.preview(agent);
    expect(candidate.summary.patch).toEqual(patch);
    return candidate;
  }
  async function expectBroadcast() {
    const candidate = preview();
    const tx = await host.commit(agent);
    expect(agent.goal.value?.skillId).toBe("program-delivery");
    expect(values(host.getParams())).toEqual({ ...values(host.before), ...patch });
    expect(Math.abs(host.pipeline.state.value.processResult!.metricsAfter.lufs + 23)).toBeLessThanOrEqual(0.3);
    expect(agent.lastEvaluation.value?.success).toBe("met");
    expect(exportAudio).not.toHaveBeenCalled();
    return { tx, candidate };
  }
  return { ...host, agent, getScope, fetchImpl, exportAudio, messages, expectUnchanged, preview, expectBroadcast };
}

describe("useAgent 专项技能流程", () => {
  it("在线纯建议零 DSP，明确请求方案并收到合法工具后才试听和复测", async () => {
    const host = await setup();
    await host.agent.submit(request);
    expect(host.fetchImpl).toHaveBeenCalledTimes(1);
    expect(host.agent.mode.value).toBe("online");
    expect(host.messages()).toContain(advice);
    expect(host.agent.rounds.value).toHaveLength(0);
    expect(host.deps.studioPreview.stats().dspTotal).toBe(0);
    host.expectUnchanged();
    host.fetchImpl.mockResolvedValueOnce(
      response({
        plan: {
          mode: "tools",
          steps: [{ tool: "render_preview", args: { variants: [{ params: patch }], present: true } }],
        },
      }),
    );
    await host.agent.submit(request);
    await host.expectBroadcast();
  });
  it("丢弃模型越权导出计划和回复，保留本地技能且不创建导出审批", async () => {
    const host = await setup();
    host.fetchImpl.mockResolvedValueOnce(
      response({
        reply: "越权导出建议",
        plan: {
          mode: "confirm",
          steps: [
            {
              stepId: "export-1",
              tool: "export_audio",
              args: { artifactId: "current", format: "wav", approvalToken: "pending" },
              reason: "导出音频",
              requiresApproval: true,
            },
          ],
        },
      }),
    );
    await host.agent.submit(request);
    host.expectUnchanged();
    expect(host.agent.toolCards.value).toContainEqual(
      expect.objectContaining({ tool: "export_audio", status: "failed" }),
    );
    expect(host.agent.approvals.value).toHaveLength(0);
    expect(host.agent.rounds.value).toHaveLength(0);
    expect(host.deps.studioPreview.stats().dspTotal).toBe(0);
    expect(host.fetchImpl).toHaveBeenCalledTimes(2);
    expect(host.fetchImpl.mock.calls[1]![1]!.body).toContain("EXPORT_NOT_AVAILABLE");
    expect(host.messages()).not.toContain("越权导出建议");
    host.fetchImpl.mockResolvedValueOnce(
      response({
        plan: {
          mode: "tools",
          steps: [{ tool: "render_preview", args: { variants: [{ params: patch }], present: true } }],
        },
      }),
    );
    await host.agent.submit(request);
    await host.expectBroadcast();
  });
  it("网关不可用时提示降级并执行本地技能", async () => {
    const host = await setup();
    host.fetchImpl.mockRejectedValue(new TypeError("offline"));
    await host.agent.submit(request);
    expect(host.fetchImpl).toHaveBeenCalled();
    expect(host.agent.mode.value).toBe("degraded");
    expect(host.messages()).toContain("降级");
    await host.expectBroadcast();
  });
  it("离线确认模式允许拒绝，重新提交后仅执行一次批准的补丁", async () => {
    const host = await setup(false);
    const { agent } = host;
    agent.setExecutionMode("confirm");
    await agent.submit(request);
    const rejected = host.preview();
    await agent.rejectRound("none");
    expect(agent.rounds.value.at(-1)?.rejected).toBe(true);
    host.expectUnchanged();
    expect((await agent.commitCandidate(rejected.id)).ok).toBe(false);
    host.expectUnchanged();
    await agent.submit(request);
    const { candidate } = await host.expectBroadcast();
    expect((await agent.commitCandidate(candidate.id)).ok).toBe(false);
    expect(host.processFull).toHaveBeenCalledTimes(1);
    expect(host.record).toHaveBeenCalledTimes(1);
    expect(agent.transactions.value).toHaveLength(1);
    expect(agent.pending.value).toBeNull();
    expect(agent.mode.value).toBe("offline");
    expect(host.fetchImpl).not.toHaveBeenCalled();
  });
  it("显式要求审批时，文件切换使待确认补丁过期", async () => {
    const host = await setup();
    host.fetchImpl.mockResolvedValueOnce(
      response({
        plan: {
          mode: "tools",
          steps: [{ tool: "render_preview", args: { variants: [{ params: patch }], present: true } }],
        },
      }),
    );
    await host.agent.submit(`${request}，先问我`);
    const candidate = host.preview();
    host.pipeline.reset();
    await host.pipeline.loadFile(new File([], "next.wav"));
    const outcome = await host.agent.commitCandidate(candidate.id);
    expect(outcome).toMatchObject({
      ok: false,
      code: "AGENT_TRANSACTION_EXPIRED",
      message: expect.stringContaining("重新试听"),
    });
    expect(host.agent.rounds.value.at(-1)?.canCommit).toBe(false);
    expect(host.commitChosen).not.toHaveBeenCalled();
    expect(host.applyParams).not.toHaveBeenCalled();
    expect(host.restoreParams).not.toHaveBeenCalled();
    expect(host.exportAudio).not.toHaveBeenCalled();
    expect(host.processFull).not.toHaveBeenCalled();
    expect(host.record).not.toHaveBeenCalled();
    expect(host.agent.transactions.value).toHaveLength(0);
    expect(host.getParams()).toEqual(host.before);
  });
  it("在线请求期间参数版本变化，丢弃过期建议和动作", async () => {
    const host = await setup();
    host.fetchImpl.mockImplementationOnce(async () => {
      host.getScope.mockReturnValue("audio-1:revision-2");
      return response({ reply: advice });
    });
    await host.agent.submit(request);
    expect(host.messages()).toContain("重新提出请求");
    expect(host.messages()).not.toContain(advice);
    expect(host.agent.busy.value).toBe(false);
    expect(host.agent.pending.value).toBeNull();
    host.expectUnchanged();
  });
  it("撤销恢复原参数并使结果失效，同一事务不能重复撤销", async () => {
    const host = await setup(false);
    await host.agent.submit(request);
    const { tx } = await host.expectBroadcast();
    expect(host.agent.undoCommitted(tx.transactionId).ok).toBe(true);
    expect(host.agent.undoCommitted(tx.transactionId).ok).toBe(false);
    expect(host.restoreParams).toHaveBeenCalledTimes(1);
    expect(host.getParams()).toEqual(host.before);
    expect(host.invalidateResult).toHaveBeenCalledTimes(1);
    expect(host.agent.transactions.value[0]?.undoAvailable).toBe(false);
  });
  it("提交暂存处理异常，保留原参数且不留下成功事务", async () => {
    const host = await setup(false);
    await host.agent.submit(request);
    const candidate = host.preview();
    host.agent.chooseCandidate(candidate.id);
    host.processFull.mockRejectedValueOnce(new Error("模拟处理失败"));
    expect((await host.agent.commitCandidate(candidate.id)).ok).toBe(false);
    expect(values(host.processFull.mock.calls[0]![2])).toEqual({ ...values(host.before), ...patch });
    expect(host.getParams()).toEqual(host.before);
    expect(host.record).not.toHaveBeenCalled();
    expect(host.agent.transactions.value).toHaveLength(0);
    expect(host.agent.error.value).toBeTruthy();
    expect(host.agent.busy.value).toBe(false);
  });
  it("只读提问即使含有调整动词也只展示建议", async () => {
    const host = await setup();
    await host.agent.submit("如何按广播标准调整节目响度？");
    expect(host.agent.progress.value?.label).toContain("仅分析");
    expect(host.messages()).toContain(advice);
    expect(host.agent.pending.value).toBeNull();
    expect(host.agent.approvals.value).toHaveLength(0);
    host.expectUnchanged();
  });
  it.each(["如何调整广播响度？", "请诊断音频"])("请求中隐藏宿主文件名 · %s", async (text) => {
    const host = await setup();
    await host.agent.submit(text);
    expect(host.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = host.fetchImpl.mock.calls[0]!;
    expect(url).toBe("/api/agent");
    expect(init?.body).toContain(text);
    expect(JSON.stringify(init)).not.toContain("private-take-7391");
    if (text === "请诊断音频") expect(init?.body).toContain("已导入");
    host.expectUnchanged();
  });
});
