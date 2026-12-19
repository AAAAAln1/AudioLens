/**
 * Agent 单轮处理：协议响应分支与确定性模板路径。
 */
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { createTurnEngine } from "../../../src/app/agent-turn";
import { createSessionOps } from "../../../src/app/agent-session-ops";
import type { AgentApprovalRequest } from "../../../src/app/agent-approval";
import type { AgentDeps, AgentPendingRequest, AgentToolCard } from "../../../src/app/agent-types";
import { diagnose } from "../../../src/core/diagnose/index";
import { createSession, markTransactionUndone, setExecutionMode } from "../../../src/core/agent/session";
import { createStateMachine } from "../../../src/core/agent/state-machine";
import { evaluateGoal } from "../../../src/core/agent/goals";
import { resultSummary } from "../../../src/core/agent/plan-preflight";
import { AGENT_DEFAULTS } from "../../../src/core/llm/limits";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ProcessResult } from "../../../src/core/process/types";
import type { AgentProtocolResponse } from "../../../src/core/agent/protocol";
import type { AgentLlmRequestResult } from "../../../src/app/agent-llm";
import type { AgentEvaluation, AgentGoalSpec, AgentTransaction } from "../../../src/core/agent/types";
import { measurementFixture } from "./measurement-fixture";

type ProtocolStep = NonNullable<AgentProtocolResponse["plan"]>["steps"][number];

/**
 * 构造处理结果。
 *
 * @returns 结果
 */
function processResult(): ProcessResult {
  const measurement = measurementFixture();
  return {
    samples: [new Float32Array(8)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurement,
    metricsAfter: measurement,
    warnings: [],
    deterministicFingerprint: "fp",
  };
}

/**
 * 构造请求元数据。
 *
 * @param overrides 覆盖
 * @returns 请求结果
 */
function request(overrides: Partial<AgentLlmRequestResult> = {}): AgentLlmRequestResult {
  return {
    response: null,
    errorCode: null,
    errorMessage: null,
    requestId: "req-1",
    latencyMs: 12,
    tokensEstimate: 34,
    repaired: false,
    ...overrides,
  };
}

/**
 * 构造协议响应。
 *
 * @param overrides 覆盖
 * @returns 响应
 */
function response(overrides: Partial<AgentProtocolResponse> = {}): AgentProtocolResponse {
  return { reply: "好的", goal: null, plan: null, ...overrides };
}

/**
 * 构造步骤。
 *
 * @param overrides 覆盖
 * @returns 步骤
 */
function step(overrides: Partial<ProtocolStep> = {}): ProtocolStep {
  return {
    stepId: "s1",
    tool: "apply_params",
    args: { params: { "loudness.targetLufs": -14 } },
    reason: "提高响度",
    requiresApproval: false,
    ...overrides,
  };
}

/**
 * 构造协议目标。
 *
 * @returns 目标
 */
function protocolGoal(): NonNullable<AgentProtocolResponse["goal"]> {
  return {
    type: "loudness",
    target: { lufs: -14 },
    tolerance: { lufs: 0.3 },
    constraints: ["no_clipping"],
    measurable: true,
  };
}

/**
 * 构造可撤销事务。
 *
 * @returns 事务
 */
function transaction(): AgentTransaction {
  return {
    transactionId: "txn-old",
    source: "agent",
    beforeParams: createDefaultState(),
    afterParams: createDefaultState(),
    beforeResultFingerprint: "fp",
    afterResultFingerprint: "fp",
    changeSet: [],
    startedAt: "2026-12-11T00:00:00.000Z",
    appliedAt: "2026-12-11T00:00:00.000Z",
    undoAvailable: true,
    evaluation: null,
    auditEntries: [],
    iteration: 0,
  };
}

/**
 * 构造测试宿主。
 *
 * @param options 选项
 * @returns 宿主与引擎
 */
function harness(
  options: {
    maxToolCalls?: number;
    executionMode?: "auto" | "confirm";
    withTransaction?: boolean;
    initialStage?: "idle" | "understanding" | "proposing";
  } = {},
) {
  const measurement = measurementFixture();
  const diagnosis = diagnose(measurement);
  const deps: AgentDeps = {
    getParams: () => createDefaultState(),
    applyParams: vi.fn(async () => processResult()),
    restoreParams: vi.fn(),
    getResultFingerprint: () => "fp",
    chain: "product",
    getMeasurement: () => measurement,
    getDiagnosis: () => diagnosis,
    getFileName: () => "voice.wav",
    getSelection: () => null,
    gateway: {
      schemaVersion: 1,
      enabled: true,
      endpoint: "/api/agent",
      model: "custom:11111111-2222-4333-8444-555555555555",
      timeoutMs: 1000,
      maxRetries: 0,
      maxTurns: 2,
      maxToolCalls: options.maxToolCalls ?? 8,
      maxIterations: 3,
    },
  };
  const session = ref(createSession(deps.getParams()));
  if (options.withTransaction) {
    session.value = { ...session.value, transactions: [transaction()] };
  }
  if (options.executionMode) {
    session.value = setExecutionMode(session.value, options.executionMode);
  }
  const error = ref<string | null>(null);
  const goal = ref<AgentGoalSpec | null>(null);
  const lastEvaluation = ref<AgentEvaluation | null>(null);
  const pending = ref<AgentPendingRequest | null>(null);
  const approvals = ref<readonly AgentApprovalRequest[]>([]);
  const toolCards = ref<readonly AgentToolCard[]>([]);
  const machine = createStateMachine(options.initialStage ?? "idle");
  const ops = createSessionOps({ deps, session, toolCards, machine, now: () => "2026-12-11T00:00:00.000Z" });
  const execute = vi.fn<(target: AgentGoalSpec, patch: Record<string, unknown>) => Promise<null>>(async () => null);
  const undo = vi.fn<(transactionId: string) => boolean | void>(() => true);
  const engine = createTurnEngine({
    deps,
    session,
    error,
    goal,
    lastEvaluation,
    pending,
    approvals,
    machine,
    ops,
    execute,
    undo,
  });
  return { engine, ops, session, error, goal, pending, approvals, toolCards, machine, execute, undo, deps };
}

describe("handleProtocol", () => {
  const rollback = step({ stepId: "undo", tool: "rollback_params", args: { transactionId: "txn-old" } });
  const exportStep = step({ stepId: "export", tool: "export_audio", args: {}, requiresApproval: true });
  const measure = step({ stepId: "measure", tool: "measure_audio", args: {} });

  it("只读测量的卡片与轨迹共享步骤、耗时和结果，不经过审批", async () => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(response({ plan: { mode: "direct", steps: [measure] } }), request(), "测量");
    const trace = host.session.value.toolTrace[0]!;
    expect(trace).toMatchObject({
      stepId: "measure",
      ok: true,
      errorCode: null,
      resultSummary: expect.stringContaining("LUFS"),
    });
    expect(trace.durationMs).toBeGreaterThanOrEqual(0);
    expect(host.toolCards.value.at(-1)).toMatchObject({
      status: "ok",
      stepId: trace.stepId,
      durationMs: trace.durationMs,
      resultSummary: trace.resultSummary,
    });
    expect(host.machine.log.map(({ to }) => to)).toEqual(["idle"]);
  });

  it.each(["direct", "confirm"] as const)("%s 前置读取失败阻止撤销、审批和参数应用", async (mode) => {
    const host = harness({ withTransaction: true, initialStage: "proposing" });
    const fail = step({
      stepId: "read",
      tool: "explain_parameter",
      args: { paramKey: "missing", approvalToken: "secret" },
    });
    await host.engine.handleProtocol(
      response({ plan: { mode, steps: [fail, rollback, step(), exportStep] } }),
      request(),
      "调整",
    );
    expect(host.error.value).toBe("AGENT_TOOL_FAILED");
    expect(host.session.value.toolTrace[0]).toMatchObject({ ok: false, stepId: "read", errorCode: host.error.value });
    expect(host.toolCards.value.at(-1)).toMatchObject({
      status: "failed",
      errorCode: host.error.value,
      argsSummary: expect.not.stringContaining("secret"),
    });
    expect(host.undo).not.toHaveBeenCalled();
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.pending.value).toBeNull();
    expect(host.approvals.value).toEqual([]);
    expect(host.machine.stage).toBe("idle");
  });

  it("读取快照异常转为失败轨迹", async () => {
    const host = harness({ initialStage: "proposing" });
    vi.spyOn(host.ops, "buildContext").mockImplementation(() => {
      throw new Error("private");
    });
    await host.engine.handleProtocol(response({ plan: { mode: "direct", steps: [measure] } }), request(), "测量");
    expect(host.error.value).toBe("AGENT_TOOL_FAILED");
    expect(host.session.value.toolTrace[0]?.resultSummary).not.toContain("private");
  });

  it.each(["direct", "confirm"] as const)("%s 测量仅绑定本轮处理后的指标", async (mode) => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(response({ plan: { mode, steps: [measure, step()] } }), request(), "更响");
    const target = mode === "direct" ? host.execute.mock.calls[0]![0] : host.pending.value!.goal;
    expect(target.resultSteps).toEqual([measure]);
    expect(host.session.value.plan?.steps.map(({ stepId }) => stepId)).toEqual(["s1", "measure"]);
    expect(host.session.value.toolTrace).toEqual([]);
    expect(host.toolCards.value.map(({ tool }) => tool)).toEqual(["llm_request"]);
    const after = measurementFixture({ lufs: -13, truePeakDbtp: -2 });
    const evaluation = evaluateGoal(target, measurementFixture({ lufs: -24 }), after, "txn", 0);
    expect(resultSummary("measure_audio", evaluation)).toBe("LUFS -13，真峰值 -2 dBTP");
  });

  it("建议不触发撤销或审批", async () => {
    const host = harness({ initialStage: "proposing", withTransaction: true });
    await host.engine.handleProtocol(
      response({ plan: { mode: "suggest", steps: [rollback, exportStep] } }),
      request(),
      "建议",
    );
    expect(host.undo).not.toHaveBeenCalled();
    expect(host.approvals.value).toEqual([]);
    expect(host.machine.stage).toBe("idle");
  });

  it.each([false, undefined])("撤销返回 %s 且未更新事务时不报告成功或继续应用", async (value) => {
    const host = harness({ initialStage: "proposing", withTransaction: true });
    host.undo.mockReturnValue(value);
    await host.engine.handleProtocol(
      response({ plan: { mode: "direct", steps: [rollback, step()] } }),
      request(),
      "撤销",
    );
    expect(host.error.value).toBe("AGENT_ROLLBACK_FAILED");
    expect(host.toolCards.value.at(-1)).toMatchObject({
      stepId: "undo",
      status: "failed",
      errorCode: host.error.value,
    });
    expect(host.execute).not.toHaveBeenCalled();
  });

  it("兼容旧宿主通过事务状态确认撤销", async () => {
    const host = harness({ initialStage: "proposing", withTransaction: true });
    host.undo.mockImplementation((id) => {
      host.session.value = markTransactionUndone(host.session.value, id);
    });
    await host.engine.handleProtocol(response({ plan: { mode: "direct", steps: [rollback] } }), request(), "撤销");
    expect(host.toolCards.value.at(-1)).toMatchObject({ stepId: "undo", status: "ok", errorCode: null });
    expect(host.session.value.toolTrace.at(-1)?.ok).toBe(true);
  });

  it("非法预算回退至统一配置", async () => {
    const host = harness({ initialStage: "proposing", maxToolCalls: -1 });
    await host.engine.handleProtocol(response({ plan: { mode: "direct", steps: [step()] } }), request(), "更响");
    expect(host.session.value.plan?.maxToolCalls).toBe(AGENT_DEFAULTS.maxToolCalls);
  });

  it("工具调用超过上限时拒绝执行", async () => {
    const host = harness({ maxToolCalls: 1, initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({
        plan: {
          mode: "direct",
          steps: [step(), step({ stepId: "s2", tool: "measure_audio", args: {} })],
        },
      }),
      request(),
      "更响",
    );
    expect(host.error.value).toBe("AGENT_TURN_LIMIT");
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.toolCards.value.every((card) => card.tool === "llm_request")).toBe(true);
  });

  it("suggest 模式只给建议不执行", async () => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(response({ plan: { mode: "suggest", steps: [step()] } }), request(), "更响");
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.machine.stage).toBe("idle");
  });

  it("未知参数键拒绝执行", async () => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({
        plan: { mode: "direct", steps: [step({ args: { params: { "nope.param": 1 } } })] },
        goal: protocolGoal(),
      }),
      request(),
      "更响",
    );
    expect(host.error.value).toBe("PARAM_UNKNOWN_KEY");
    expect(host.execute).not.toHaveBeenCalled();
  });

  it("空补丁回到空闲", async () => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({
        plan: { mode: "direct", steps: [step({ tool: "rollback_params", args: { transactionId: "missing" } })] },
      }),
      request(),
      "更响",
    );
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.toolCards.value.some((card) => card.tool === "rollback_params" && card.status === "failed")).toBe(true);
    expect(host.machine.stage).toBe("idle");
  });

  it("rollback 命中可撤销事务时调用 undo", async () => {
    const host = harness({ withTransaction: true, initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({
        plan: { mode: "direct", steps: [step({ tool: "rollback_params", args: { transactionId: "txn-old" } })] },
      }),
      request(),
      "撤销",
    );
    expect(host.undo).toHaveBeenCalledWith("txn-old");
    expect(host.toolCards.value.some((card) => card.tool === "rollback_params" && card.status === "ok")).toBe(true);
  });

  it("破坏性操作创建一次性审批并进入等待确认", async () => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({
        plan: {
          mode: "confirm",
          steps: [
            step({
              tool: "export_audio",
              args: { artifactId: "a", format: "wav", approvalToken: "t" },
              requiresApproval: true,
            }),
          ],
        },
      }),
      request(),
      "导出",
    );
    expect(host.approvals.value).toHaveLength(1);
    expect(host.approvals.value[0]?.token.length).toBeGreaterThan(0);
    expect(host.machine.stage).toBe("awaiting_approval");
    expect(host.execute).not.toHaveBeenCalled();
  });

  it("direct 计划带可度量目标时直接执行", async () => {
    const host = harness({ initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({ goal: protocolGoal(), plan: { mode: "direct", steps: [step()] } }),
      request({ requestId: "req-9", repaired: true }),
      "更响",
    );
    expect(host.execute).toHaveBeenCalledTimes(1);
    const target = host.execute.mock.calls[0]?.[0];
    const patch = host.execute.mock.calls[0]?.[1];
    expect(target?.type).toBe("loudness");
    expect(patch?.["loudness.targetLufs"]).toBe(-14);
  });

  it("confirm 执行模式下写入待确认补丁", async () => {
    const host = harness({ executionMode: "confirm", initialStage: "proposing" });
    await host.engine.handleProtocol(
      response({ goal: protocolGoal(), plan: { mode: "direct", steps: [step()] } }),
      request(),
      "更响",
    );
    expect(host.pending.value?.patch["loudness.targetLufs"]).toBe(-14);
    expect(host.machine.stage).toBe("awaiting_approval");
    host.ops.logStage("executing", "确认");
    expect(host.machine.stage).toBe("executing");
    expect(host.execute).not.toHaveBeenCalled();
  });
});

describe("runDeterministic", () => {
  it("无法识别时追问", async () => {
    const host = harness({ initialStage: "understanding" });
    await host.engine.runDeterministic("嗯");
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.session.value.messages.some((message) => message.role === "agent")).toBe(true);
    expect(host.machine.stage).toBe("idle");
  });

  it("只读目标不执行参数", async () => {
    const host = harness({ initialStage: "understanding" });
    await host.engine.runDeterministic("诊断一下");
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.machine.stage).toBe("idle");
  });

  it("导出目标要求人工确认", async () => {
    const host = harness({ initialStage: "understanding" });
    await host.engine.runDeterministic("导出");
    expect(host.execute).not.toHaveBeenCalled();
    expect(host.machine.stage).toBe("idle");
  });

  it("修复目标生成补丁并执行", async () => {
    const host = harness({ initialStage: "understanding" });
    await host.engine.runDeterministic("把声音处理到 -14 LUFS");
    expect(host.execute).toHaveBeenCalledTimes(1);
    const target = host.execute.mock.calls[0]?.[0];
    expect(target?.type).toBe("loudness");
    expect(target?.target["lufs"]).toBe(-14);
  });

  it("confirm 模式下修复目标等待确认", async () => {
    const host = harness({ executionMode: "confirm", initialStage: "understanding" });
    await host.engine.runDeterministic("把声音处理到 -14 LUFS");
    expect(host.pending.value).not.toBeNull();
    expect(host.machine.stage).toBe("awaiting_approval");
    expect(host.execute).not.toHaveBeenCalled();
  });

  it("澄清计数在成功后重置", async () => {
    const host = harness({ initialStage: "understanding" });
    await host.engine.runDeterministic("嗯");
    expect(host.execute).not.toHaveBeenCalled();
    await host.engine.runDeterministic("嗯");
    expect(host.execute).toHaveBeenCalledTimes(1);
    host.engine.resetClarification();
    await host.engine.runDeterministic("嗯");
    expect(host.execute).toHaveBeenCalledTimes(1);
  });
});
