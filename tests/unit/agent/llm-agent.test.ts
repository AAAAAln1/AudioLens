import { describe, expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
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

/**
 * 构造处理结果。
 *
 * @param lufs 处理后响度
 * @returns 结果
 */
function result(lufs = -14): ProcessResult {
  return {
    samples: [new Float32Array(16), new Float32Array(16)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurementFixture({ lufs: -24, truePeakDbtp: -2 }),
    metricsAfter: measurementFixture({ lufs, truePeakDbtp: -1.2 }),
    warnings: [],
    deterministicFingerprint: "llm-agent-fp",
  };
}

/**
 * 构造宿主。
 *
 * @param withGateway 是否启用 LLM
 * @returns 宿主与记录
 */
function host(withGateway = true) {
  let params = createDefaultState();
  let tokenSeq = 0;
  const restores: ParamState[] = [];
  const applySpy = vi.fn(async (next: ParamState) => {
    params = next;
    return result();
  });
  return {
    restores,
    applyParams: applySpy,
    deps: {
      getParams: (): ParamState => params,
      applyParams: applySpy,
      restoreParams: vi.fn((previous: ParamState) => {
        restores.push(previous);
        params = previous;
      }),
      getResultFingerprint: (): string | null => "prev-fp",
      chain: "product" as const,
      now: (): string => "2026-01-01T00:00:00.000Z",
      nextId: (): string => "txn-llm",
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
    const fixture = host();
    const mock = fetchQueue([processingPlan(mode, params)]);
    const agent = useAgent({ ...fixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("调整均衡并验证");
    if (mode === "confirm") {
      expect(agent.pending.value?.patch).toEqual(normalized);
      expect(fixture.applyParams).not.toHaveBeenCalled();
      expect(agent.toolCards.value.map((card) => card.tool)).toEqual(["llm_request"]);
      await agent.approve();
    }
    expect(mock.calls()).toBe(1);
    expect(fixture.applyParams).toHaveBeenCalledTimes(1);
    for (const [key, value] of Object.entries(normalized)) expect(fixture.deps.getParams()[key]?.value).toEqual(value);
    const order = ["apply_params", "compare_metrics", "evaluate_goal", "evaluate_result"];
    expect(agent.session.value.plan?.steps.map((step) => step.tool)).toEqual(order);
    expect(agent.session.value.plan?.steps[0]?.args["params"]).toEqual(normalized);
    expect(agent.toolCards.value.map((card) => card.tool)).toEqual(["llm_request", ...order]);
    expect(agent.toolCards.value.every((card) => card.status === "ok")).toBe(true);
    expect(agent.session.value.toolTrace.map((entry) => entry.tool)).toEqual(order);
    expect(agent.toolCards.value[2]?.resultSummary).toContain("-24.00 → -14.00");
  });

  it.each([{ "eq.maxCut": -1 }, { "eq.maxBoost": 13 }, { "eq.maxCut": [1, 2] }, { "filter.highPassOrder": 5 }])(
    "非法值 %j 整单拒绝且不进入确认",
    async (invalid) => {
      const fixture = host();
      const mock = fetchQueue([processingPlan("confirm", { ...params, ...invalid })]);
      const agent = useAgent({ ...fixture.deps, fetchImpl: mock.fetchImpl });
      await agent.submit("调整均衡并验证");
      expect(agent.error.value).toBe("PARAM_INVALID");
      expect(agent.pending.value).toBeNull();
      expect(agent.session.value.toolTrace).toHaveLength(0);
      expect(fixture.applyParams).not.toHaveBeenCalled();
      expect(fixture.deps.restoreParams).not.toHaveBeenCalled();
    },
  );

  it("建议、无变更和执行失败都不发布上轮评估", async () => {
    const fixture = host();
    const mock = fetchQueue([
      DIRECT_PLAN,
      processingPlan("suggest", params),
      processingPlan("direct", { "loudness.targetLufs": -14 }),
      processingPlan("direct", params),
    ]);
    const agent = useAgent({ ...fixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把响度调到 -14 LUFS");
    expect(agent.lastEvaluation.value?.success).toBe("met");
    await agent.submit("给出建议");
    await agent.submit("重复应用");
    fixture.applyParams.mockRejectedValueOnce(new Error("渲染失败"));
    await agent.submit("调整均衡并验证");
    expect(fixture.applyParams).toHaveBeenCalledTimes(2);
    expect(agent.session.value.toolTrace).toMatchObject([
      { tool: "apply_params", ok: true, errorCode: null },
      { tool: "apply_params", ok: false, errorCode: "AGENT_TOOL_FAILED" },
    ]);
    expect(agent.toolCards.value.at(-1)?.status).toBe("failed");
  });
});

describe("Agent LLM 计划接入", () => {
  it("direct 计划直接执行可逆参数并自动评估", async () => {
    const hostFixture = host();
    const mock = fetchQueue([DIRECT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把响度调到 -14 LUFS");
    expect(hostFixture.applyParams).toHaveBeenCalledTimes(1);
    expect(agent.mode.value).toBe("online");
    expect(agent.transactions.value).toHaveLength(1);
    expect(agent.lastEvaluation.value?.success).toBe("met");
    expect(agent.toolCards.value.some((card) => card.tool === "llm_request" && card.status === "ok")).toBe(true);
    expect(agent.toolCards.value.some((card) => card.tool === "apply_params" && card.status === "ok")).toBe(true);
    expect(mock.calls()).toBe(1);
  });

  it("非法输出修复一次后成功", async () => {
    const hostFixture = host();
    const mock = fetchQueue(["not json", DIRECT_PLAN]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把响度调到 -14 LUFS");
    expect(mock.calls()).toBe(2);
    expect(hostFixture.applyParams).toHaveBeenCalledTimes(1);
    expect(agent.mode.value).toBe("online");
  });

  it("两次非法输出降级离线模板且仍可执行", async () => {
    const hostFixture = host();
    const mock = fetchQueue(["not json", "still bad"]);
    const agent = useAgent({ ...hostFixture.deps, fetchImpl: mock.fetchImpl });
    await agent.submit("把声音处理到 -14 LUFS");
    expect(mock.calls()).toBe(2);
    expect(agent.mode.value).toBe("degraded");
    expect(hostFixture.applyParams).toHaveBeenCalledTimes(1);
    expect(agent.session.value.messages.some((message) => message.text.includes("已降级"))).toBe(true);
  });

  it("破坏性导出必须确认；拒绝无副作用，确认只执行一次", async () => {
    const hostFixture = host();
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
    expect(agent.session.value.messages.some((message) => message.text.includes("未写入任何文件"))).toBe(true);

    await agent.submit("导出当前音频");
    const secondToken = agent.approvals.value.find((entry) => !entry.consumed)?.token ?? "";
    await agent.approveDestructive(secondToken);
    expect(exportAudio).toHaveBeenCalledTimes(1);
    await agent.approveDestructive(secondToken);
    expect(exportAudio).toHaveBeenCalledTimes(1);
  });

  it("suggest 计划只建议不执行", async () => {
    const hostFixture = host();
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
    const hostFixture = host();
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
    const hostFixture = host(false);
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
    const hostFixture = host();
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
    const hostFixture = host();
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
    const hostFixture = host();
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
  const h = host(),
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
  expect(agent.pending.value).toBeTruthy();
  version++;
  await agent.approve();
  expect(h.applyParams).not.toHaveBeenCalled();
  expect(h.restores).toEqual([]);
});
