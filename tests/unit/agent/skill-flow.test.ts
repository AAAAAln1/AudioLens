import { describe, expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "./measurement-fixture";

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

function setup(enabled = true) {
  const before = createDefaultState();
  let params = { ...before };
  const measurement = measurementFixture();
  const getScope = vi.fn(() => "audio-1:revision-1");
  const fetchImpl = vi.fn<typeof fetch>(async () => response({ reply: advice }));
  const processAudio = vi.fn(
    async (): Promise<ProcessResult> => ({
      samples: [new Float32Array(16), new Float32Array(16)],
      sampleRate: 48000,
      stages: [],
      metricsBefore: measurement,
      metricsAfter: measurementFixture({ lufs: -23, truePeakDbtp: -2 }),
      warnings: [],
      deterministicFingerprint: "broadcast-result",
    }),
  );
  const applyParams = vi.fn(async (next: ParamState) => {
    // 先写入参数再处理，确保处理失败时必须真正恢复宿主状态。
    params = next;
    return processAudio();
  });
  const restoreParams = vi.fn((previous: ParamState) => {
    params = previous;
  });
  const invalidateResult = vi.fn();
  const exportAudio = vi.fn();
  const agent = useAgent({
    chain: "product",
    getParams: () => params,
    getMeasurement: () => measurement,
    getFileName: () => fileName,
    getResultFingerprint: () => "before",
    getScope,
    applyParams,
    restoreParams,
    invalidateResult,
    exportAudio,
    fetchImpl,
    gateway: {
      schemaVersion: 1,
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
  const messages = () => agent.session.value.messages.map((message) => message.text).join("\n");
  function expectUnchanged() {
    expect(applyParams).not.toHaveBeenCalled();
    expect(restoreParams).not.toHaveBeenCalled();
    expect(exportAudio).not.toHaveBeenCalled();
    expect(params).toEqual(before);
    expect(agent.transactions.value).toHaveLength(0);
  }
  function expectBroadcast() {
    expect(agent.goal.value?.skillId).toBe("program-delivery");
    expect(applyParams).toHaveBeenCalledTimes(1);
    expect(values(params)).toEqual({ ...values(before), ...patch });
    expect(agent.transactions.value).toHaveLength(1);
    expect(agent.lastEvaluation.value?.success).toBe("met");
  }
  return {
    agent,
    before,
    getScope,
    fetchImpl,
    processAudio,
    applyParams,
    restoreParams,
    invalidateResult,
    exportAudio,
    messages,
    expectUnchanged,
    expectBroadcast,
    getParams: () => params,
  };
}

describe("useAgent 专项技能流程", () => {
  it("在线建议只补充听辨说明，执行本地广播目标并复测", async () => {
    const host = setup();
    await host.agent.submit(request);
    expect(host.fetchImpl).toHaveBeenCalledTimes(1);
    expect(host.agent.mode.value).toBe("online");
    expect(host.messages()).toContain(`听辨建议 · ${advice}`);
    host.expectBroadcast();
  });

  it("丢弃模型越权导出计划和回复，保留本地技能且不创建导出审批", async () => {
    const host = setup();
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
    expect(host.fetchImpl).toHaveBeenCalledTimes(1);
    expect(host.agent.mode.value).toBe("degraded");
    expect(host.agent.toolCards.value).toContainEqual(
      expect.objectContaining({ tool: "llm_request", status: "failed" }),
    );
    expect(host.messages()).not.toContain("越权导出建议");
    expect(host.agent.approvals.value).toHaveLength(0);
    expect(host.exportAudio).not.toHaveBeenCalled();
    host.expectBroadcast();
  });

  it("网关不可用时提示降级并执行本地技能", async () => {
    const host = setup();
    host.fetchImpl.mockRejectedValue(new TypeError("offline"));
    await host.agent.submit(request);
    expect(host.fetchImpl).toHaveBeenCalled();
    expect(host.agent.mode.value).toBe("degraded");
    expect(host.messages()).toContain("降级");
    host.expectBroadcast();
  });

  it("离线确认模式允许拒绝，重新提交后仅执行一次批准的补丁", async () => {
    const host = setup(false);
    const { agent } = host;
    agent.setExecutionMode("confirm");
    await agent.submit(request);
    expect(agent.pending.value?.patch).toEqual(patch);
    agent.reject();
    expect(agent.pending.value).toBeNull();
    await agent.submit(request);
    expect(agent.pending.value?.patch).toEqual(patch);
    host.expectUnchanged();
    await agent.approve();
    await agent.approve();
    expect(agent.pending.value).toBeNull();
    expect(agent.mode.value).toBe("offline");
    expect(host.fetchImpl).not.toHaveBeenCalled();
    host.expectBroadcast();
  });

  it("显式要求审批时，文件切换使待确认补丁过期", async () => {
    const host = setup();
    await host.agent.submit(`${request}，先问我`);
    expect(host.agent.pending.value?.patch).toEqual(patch);
    host.getScope.mockReturnValue("audio-2:revision-1");
    await host.agent.approve();
    expect(host.agent.pending.value).toBeNull();
    expect(host.messages()).toContain("重新提出请求");
    host.expectUnchanged();
  });

  it("在线请求期间参数版本变化，丢弃过期建议和动作", async () => {
    const host = setup();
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
    const host = setup(false);
    await host.agent.submit(request);
    host.expectBroadcast();
    const id = host.agent.transactions.value[0]!.transactionId;
    host.agent.undo(id);
    host.agent.undo(id);
    expect(host.restoreParams).toHaveBeenCalledTimes(1);
    expect(host.getParams()).toEqual(host.before);
    expect(host.invalidateResult).toHaveBeenCalledTimes(1);
    expect(host.agent.transactions.value[0]?.undoAvailable).toBe(false);
  });

  it("参数写入后处理异常，回滚且不留下成功事务", async () => {
    const host = setup(false);
    host.processAudio.mockRejectedValueOnce(new Error("模拟处理失败"));
    await host.agent.submit(request);
    expect(values(host.applyParams.mock.calls[0]![0])).toEqual({ ...values(host.before), ...patch });
    expect(host.restoreParams).toHaveBeenCalledWith(host.before);
    expect(host.getParams()).toEqual(host.before);
    expect(host.agent.transactions.value).toHaveLength(0);
    expect(host.agent.error.value).toBeTruthy();
    expect(host.agent.busy.value).toBe(false);
  });

  it("只读提问即使含有调整动词也只展示建议", async () => {
    const host = setup();
    await host.agent.submit("如何按广播标准调整节目响度？");
    expect(host.messages()).toContain("仅分析");
    expect(host.messages()).toContain(advice);
    expect(host.agent.pending.value).toBeNull();
    expect(host.agent.approvals.value).toHaveLength(0);
    host.expectUnchanged();
  });

  it.each(["如何调整广播响度？", "请诊断音频"])("请求中隐藏宿主文件名 · %s", async (text) => {
    const host = setup();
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
