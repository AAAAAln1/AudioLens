import { describe, expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { studioFixture } from "./studio-transaction-fixture";
import type { AgentGatewayConfig } from "../../../src/core/llm/gateway";
import { measurementFixture } from "./measurement-fixture";

/**
 * 构造 Gateway 配置。
 *
 * @returns 配置
 */
function gateway(): AgentGatewayConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    endpoint: "/api/agent",
    model: "custom:11111111-2222-4333-8444-555555555555",
    timeoutMs: 20000,
    maxRetries: 2,
    maxTurns: 4,
    maxToolCalls: 8,
    maxIterations: 3,
  };
}

async function host(withGateway = true, published = false) {
  const studio = await studioFixture({ published });
  let tokenSeq = 0;
  return {
    ...studio,
    deps: {
      ...studio.deps,
      ...(withGateway
        ? {
            gateway: gateway(),
            randomToken: (): string => {
              tokenSeq += 1;
              return `token-${tokenSeq}`;
            },
          }
        : {}),
    },
  };
}

/**
 * 构造只返回固定内容的 fetch。
 *
 * @param contents 每次调用的内容（超出后复用最后一个）
 * @returns fetch 与调用计数
 */
function fetchQueue(contents: string[]): { fetchImpl: typeof fetch; calls: () => number } {
  let count = 0;
  return {
    calls: () => count,
    fetchImpl: (async () => {
      const content = contents[Math.min(count, contents.length - 1)] ?? "";
      count += 1;
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  };
}

const DIRECT_PLAN = JSON.stringify({
  reply: "好的，我会把响度调到 -14 LUFS。",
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
        stepId: "step-1",
        tool: "apply_params",
        args: { params: { "loudness.targetLufs": -14 } },
        reason: "提高响度",
        requiresApproval: false,
      },
    ],
  },
});

const EXPORT_PLAN = JSON.stringify({
  reply: "需要导出音频，请确认。",
  plan: {
    mode: "confirm",
    steps: [
      {
        stepId: "step-1",
        tool: "export_audio",
        args: { artifactId: "current", format: "wav", approvalToken: "pending" },
        reason: "用户要求导出",
        requiresApproval: true,
      },
    ],
  },
});

function processingPlan(mode: "direct" | "confirm" | "suggest", params: Record<string, unknown>): string {
  const steps = ["compare_metrics", "apply_params", "evaluate_goal", "evaluate_result"].map((tool) => ({
    stepId: tool,
    tool,
    args: tool === "apply_params" ? { params } : {},
    reason: "调整并验证",
    requiresApproval: false,
  }));
  return JSON.stringify({ ...JSON.parse(DIRECT_PLAN), plan: { mode, steps } });
}

describe("模型补丁预检与依赖顺序", () => {
  const params = { "eq.maxCut": 3, "eq.maxBoost": 2, "filter.highPassOrder": 4 };
  const normalized = {
    "eq.maxCut": Array(17).fill(3),
    "eq.maxBoost": Array(17).fill(2),
    "filter.highPassOrder": "4",
    "loudness.preserveInput": true,
  };

  it.each(["direct", "confirm"] as const)("%s 本地修正后只发布一次本轮结果", async (mode) => {
    const fixture = await host();
    const mock = fetchQueue([processingPlan(mode, params)]);
    const agent = useAgent({ ...fixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("调整均衡并验证");
    const candidate = fixture.preview(agent);
    expect(candidate.summary.patch).toEqual(normalized);
    expect(mock.calls()).toBe(1);
    expect(agent.lastEvaluation.value).toBeNull();
    const tx = await fixture.commit(agent);
    for (const [key, value] of Object.entries(normalized)) expect(fixture.getParams()[key]?.value).toEqual(value);
    const order = ["render_preview", "compare_metrics", "evaluate_goal", "evaluate_result"];
    expect(agent.toolCards.value.map((card) => card.tool)).toEqual(["llm_request", ...order]);
    expect(agent.toolCards.value.every((card) => card.status === "ok")).toBe(true);
    expect(agent.session.value.toolTrace.map((entry) => entry.tool)).toEqual(order);
    const { metricsBefore, metricsAfter } = fixture.pipeline.state.value.processResult!;
    expect(tx.evaluation?.metrics).toContainEqual(
      expect.objectContaining({ metric: "lufs", before: metricsBefore.lufs, after: metricsAfter.lufs }),
    );
    const measured = candidate.summary.remeasure!;
    expect(agent.toolCards.value.find((card) => card.tool === "compare_metrics")?.resultSummary).toContain(
      `${measured.dry.lufs.toFixed(2)} → ${measured.variant.lufs.toFixed(2)}`,
    );
  });

  it.each([{ "eq.maxCut": -1 }, { "eq.maxBoost": 13 }, { "eq.maxCut": [1, 2] }, { "filter.highPassOrder": 5 }])(
    "非法值 %j 整单拒绝且不进入确认",
    async (invalid) => {
      const fixture = await host();
      const mock = fetchQueue([processingPlan("confirm", { ...params, ...invalid })]);
      const agent = useAgent({ ...fixture.deps, fetchImpl: mock.fetchImpl });
      await agent.submit("调整均衡并验证");
      expect(agent.error.value).toBe("PARAM_INVALID");
      expect(agent.pending.value).toBeNull();
      expect(agent.session.value.toolTrace.every((t) => !t.ok && t.errorCode === "PARAM_INVALID")).toBe(true);
      expect(fixture.deps.studioPreview.stats().dspTotal).toBe(0);
      expect(agent.rounds.value).toHaveLength(0);
      fixture.expectUnchanged(agent);
      expect(fixture.applyParams).not.toHaveBeenCalled();
      expect(fixture.deps.restoreParams).not.toHaveBeenCalled();
    },
  );

  it("建议、无变更和执行失败都不发布上轮评估", async () => {
    const fixture = await host();
    const mock = fetchQueue([
      DIRECT_PLAN,
      processingPlan("suggest", params),
      processingPlan("direct", { "loudness.targetLufs": -14 }),
      processingPlan("direct", params),
    ]);
    const agent = useAgent({ ...fixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把响度调到 -14 LUFS");
    const tx = await fixture.commit(agent);
    expect(agent.lastEvaluation.value?.success).toBe("met");
    const previous = fixture.pipeline.state.value.processResult;
    for (const text of ["给出建议", "重复应用"]) {
      await agent.submit(text);
      expect(agent.rounds.value.filter((round) => round.canCommit)).toHaveLength(0);
      expect(fixture.processFull).toHaveBeenCalledTimes(1);
      expect(agent.transactions.value).toHaveLength(1);
      expect(agent.lastEvaluation.value).toBeNull();
    }
    await agent.submit("调整均衡并验证");
    const candidate = fixture.ready(agent);
    expect(fixture.commitChosen).toHaveBeenCalledTimes(1);
    agent.chooseCandidate(candidate.id);
    fixture.processFull.mockRejectedValueOnce(new Error("渲染失败"));
    const outcome = await agent.commitCandidate(candidate.id);
    expect(outcome.ok).toBe(false);
    expect(fixture.processFull).toHaveBeenCalledTimes(2);
    expect(fixture.record).toHaveBeenCalledTimes(1);
    expect(fixture.history.peekUndoId()).toBe(tx.transactionId);
    expect(fixture.pipeline.state.value.processResult).toBe(previous);
    expect(agent.transactions.value).toHaveLength(1);
    expect(agent.lastEvaluation.value).toBeNull();
    expect(agent.rounds.value.map((round) => round.commitState)).toEqual(["committed", "failed"]);
    expect(agent.error.value).toBe("AGENT_TOOL_FAILED");
  });
});

describe("Agent LLM 计划接入", () => {
  it("direct 计划生成试听，显式提交后自动评估", async () => {
    const hostFixture = await host();
    const mock = fetchQueue([DIRECT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把响度调到 -14 LUFS");
    await hostFixture.commit(agent);
    expect(agent.mode.value).toBe("online");
    expect(agent.transactions.value).toHaveLength(1);
    expect(agent.lastEvaluation.value?.success).toBe("met");
    expect(agent.toolCards.value.some((card) => card.tool === "llm_request" && card.status === "ok")).toBe(true);
    expect(agent.toolCards.value.some((card) => card.tool === "render_preview" && card.status === "ok")).toBe(true);
    expect(mock.calls()).toBe(1);
  });

  it("非法输出修复一次后成功", async () => {
    const hostFixture = await host();
    const mock = fetchQueue(["not json", DIRECT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把响度调到 -14 LUFS");
    expect(mock.calls()).toBe(2);
    await hostFixture.commit(agent);
    expect(agent.mode.value).toBe("online");
  });

  it("连续两次非法输出后停止，用户主动切换离线才可重新生成", async () => {
    const hostFixture = await host();
    const mock = fetchQueue(["not json", "still bad"]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把声音处理到 -14 LUFS");
    expect(mock.calls()).toBe(2);
    expect(agent.mode.value).toBe("degraded");
    hostFixture.expectUnchanged(agent);
    expect(agent.rounds.value).toHaveLength(0);
    expect(agent.session.value.messages.at(-1)?.text).toContain("未执行");
    const offline = useAgent({
      ...hostFixture.deps,
      gateway: { ...gateway(), enabled: false },
      fetchImpl: mock.fetchImpl,
    });
    await offline.submit("把声音处理到 -14 LUFS");
    await hostFixture.commit(offline);
    expect(mock.calls()).toBe(2);
  });

  it("破坏性导出必须确认；拒绝无副作用，确认只执行一次", async () => {
    const hostFixture = await host(true, true);
    const exportAudio = vi.fn();
    const mock = fetchQueue([EXPORT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl, exportAudio });
    await agent.submit("导出当前音频");
    expect(hostFixture.applyParams).not.toHaveBeenCalled();
    expect(agent.approvals.value).toHaveLength(1);
    const token = agent.approvals.value[0]?.token ?? "";
    expect(token).toBe("token-1");
    agent.rejectDestructive(token);
    expect(exportAudio).not.toHaveBeenCalled();
    hostFixture.expectUnchanged(agent);
    expect(agent.session.value.messages.some((message) => message.text.includes("未执行任何写入"))).toBe(true);

    await agent.submit("导出当前音频");
    const secondToken = agent.approvals.value.find((entry) => !entry.consumed)?.token ?? "";
    await agent.approveDestructive(secondToken);
    expect(exportAudio).toHaveBeenCalledTimes(1);
    await agent.approveDestructive(secondToken);
    expect(exportAudio).toHaveBeenCalledTimes(1);
  });

  it("suggest 计划只建议不执行", async () => {
    const hostFixture = await host();
    const mock = fetchQueue([
      JSON.stringify({
        reply: "建议降低目标响度",
        plan: {
          mode: "suggest",
          steps: [
            {
              stepId: "s1",
              tool: "apply_params",
              args: { params: { "loudness.targetLufs": -16 } },
              reason: "建议",
              requiresApproval: false,
            },
          ],
        },
      }),
    ]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("有什么建议");
    expect(hostFixture.applyParams).not.toHaveBeenCalled();
    expect(agent.session.value.messages.some((message) => message.text.includes("未修改任何参数"))).toBe(true);
  });

  it("只读工具使用真实宿主数据生成工具卡", async () => {
    const hostFixture = await host();
    const mock = fetchQueue([
      JSON.stringify({
        reply: "先看诊断",
        plan: {
          mode: "suggest",
          steps: [
            {
              stepId: "s1",
              tool: "diagnose_audio",
              args: { fileId: "current", scope: "full" },
              reason: "查看诊断",
              requiresApproval: false,
            },
            {
              stepId: "s2",
              tool: "measure_audio",
              args: { fileId: "current", scope: "full" },
              reason: "查看指标",
              requiresApproval: false,
            },
          ],
        },
      }),
    ]);
    const agent = useAgent({
      ...hostFixture.deps,
      fetchImpl: mock.fetchImpl,
      getDiagnosis: () => ({
        schemaVersion: 1,
        findings: [],
        repairableCount: 0,
        irreversibleCount: 0,
        unrepairableCount: 0,
        recommendedOrder: [],
        summaryCode: "HEALTHY",
      }),
      getMeasurement: () => measurementFixture({ lufs: -18 }),
      getFileName: () => "sample.wav",
    });
    await agent.submit("诊断");
    const cards = agent.toolCards.value;
    expect(cards.some((card) => card.tool === "diagnose_audio" && card.status === "ok")).toBe(true);
    expect(cards.some((card) => card.tool === "measure_audio" && card.status === "ok")).toBe(true);
    expect(agent.session.value.toolTrace.length).toBeGreaterThanOrEqual(2);
  });

  it("超过最大轮次后拒绝继续", async () => {
    const hostFixture = await host(false);
    const agent = useAgent({ ...hostFixture.deps, gateway: { ...gateway(), enabled: false, model: "", maxTurns: 4 } });
    await agent.submit("帮我诊断一下");
    await agent.submit("帮我诊断一下");
    await agent.submit("帮我诊断一下");
    await agent.submit("帮我诊断一下");
    expect(hostFixture.applyParams).not.toHaveBeenCalled();
    await agent.submit("第五次");
    expect(agent.error.value).toBe("AGENT_TURN_LIMIT");
    expect(hostFixture.applyParams).not.toHaveBeenCalled();
  });
});

describe("破坏性操作审批边界", () => {
  it("未知令牌与过期令牌都不执行导出", async () => {
    const hostFixture = await host(true, true);
    const exportAudio = vi.fn();
    const mock = fetchQueue([EXPORT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl, exportAudio });
    await agent.submit("导出当前音频");
    await agent.approveDestructive("missing-token");
    expect(exportAudio).not.toHaveBeenCalled();
    expect(agent.error.value).toBe("AGENT_APPROVAL_REQUIRED");
    expect(agent.session.value.messages.some((message) => message.text.includes("已过期或已使用"))).toBe(true);

    const token = agent.approvals.value[0]?.token ?? "";
    agent.approvals.value = agent.approvals.value.map((entry) =>
      entry.token === token ? { ...entry, expiresAt: Date.now() - 1 } : entry,
    );
    await agent.approveDestructive(token);
    expect(exportAudio).not.toHaveBeenCalled();
    expect(agent.error.value).toBe("AGENT_APPROVAL_REQUIRED");
  });

  it("宿主未接入导出实现时失败且不重复消费", async () => {
    const hostFixture = await host(true, true);
    const mock = fetchQueue([EXPORT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("导出当前音频");
    const token = agent.approvals.value[0]?.token ?? "";
    await agent.approveDestructive(token);
    expect(agent.error.value).toBe("AGENT_TOOL_FAILED");
    expect(agent.session.value.messages.some((message) => message.text.includes("宿主未接入导出实现"))).toBe(true);
    expect(agent.toolCards.value.some((card) => card.tool === "export_audio" && card.status === "failed")).toBe(true);
    await agent.approveDestructive(token);
    expect(agent.session.value.messages.filter((message) => message.text.includes("宿主未接入导出实现"))).toHaveLength(
      1,
    );
  });

  it("导出抛错时记录错误码并提示未重复消费令牌", async () => {
    const hostFixture = await host(true, true);
    const exportAudio = vi.fn(async () => {
      throw new Error("磁盘已满");
    });
    const mock = fetchQueue([EXPORT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl, exportAudio });
    await agent.submit("导出当前音频");
    const token = agent.approvals.value[0]?.token ?? "";
    await agent.approveDestructive(token);
    expect(exportAudio).toHaveBeenCalledTimes(1);
    expect(agent.error.value).toBe("AGENT_TOOL_FAILED");
    expect(agent.session.value.messages.some((message) => message.text.includes("未重复消费令牌"))).toBe(true);
    await agent.approveDestructive(token);
    expect(exportAudio).toHaveBeenCalledTimes(1);
  });
});
it("迟到的请求不能覆盖新会话，手调后审批和确认不得再写入", async () => {
  const h = await host(true, true),
    download = vi.fn();
  let version = 1;
  const deferred: Array<(r: Response) => void> = [];
  const agent = useAgent({
    ...h.deps,
    getMeasurement: () => measurementFixture({ lufs: -24 }),
    getScope: () => String(version),
    exportAudio: download,
    fetchImpl: () => new Promise((resolve) => deferred.push(resolve)),
  });
  const answer = (n: number, content: string) =>
    deferred[n]?.(
      new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), { status: 200 }),
    );
  const a = agent.submit("调整声音");
  expect(agent.busy.value).toBe(true);
  agent.clear();
  version++;
  const b = agent.submit("导出当前音频");
  answer(0, DIRECT_PLAN);
  await a;
  expect(agent.busy.value).toBe(true);
  answer(1, EXPORT_PLAN);
  await b;
  expect(agent.busy.value).toBe(false);
  expect(agent.approvals.value.length).toBe(1);
  const old = agent.approvals.value[0]?.token ?? "";
  version++;
  await agent.approveDestructive(old);
  expect(download).not.toHaveBeenCalled();
  agent.clear();
  agent.setExecutionMode("confirm");
  const c = agent.submit("调整响度");
  answer(2, DIRECT_PLAN);
  await c;
  const candidate = h.preview(agent);
  version++;
  h.pipeline.setParamState(h.pipeline.mergeParams({ "eq.step": 0.9 }));
  expect(await agent.commitCandidate(candidate.id)).toMatchObject({ ok: false, code: "AGENT_TRANSACTION_EXPIRED" });
  expect(h.getParams()["eq.step"]?.value).toBe(0.9);
  expect(h.applyParams).not.toHaveBeenCalled();
  expect(h.restoreParams).not.toHaveBeenCalled();
  expect(h.processFull).not.toHaveBeenCalled();
  expect(h.record).not.toHaveBeenCalled();
  expect(agent.transactions.value).toHaveLength(0);
});
