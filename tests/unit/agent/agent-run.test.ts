/**
 * Agent 直接执行运行器（app/agent-run）：停止文案、旧令牌丢弃、错误回滚文案。
 */
import { ref, type Ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { createDirectRunner, type DirectRunnerInput } from "../../../src/app/agent-run";
import type { AgentPendingRequest } from "../../../src/app/agent-types";
import { appendMessage, createSession } from "../../../src/core/agent/session";
import { canTransition, createStateMachine, type AgentStateMachine } from "../../../src/core/agent/state-machine";
import type {
  AgentAuditAction,
  AgentAuditEntry,
  AgentEvaluation,
  AgentIntent,
  AgentSession,
  AgentStage,
  AgentTransaction,
} from "../../../src/core/agent/types";
import { resolveGoal } from "../../../src/core/agent/goals";
import { createOfflineAgentConfig } from "../../../src/core/llm/gateway";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "./measurement-fixture";

/**
 * 构造意图。
 *
 * @param text 用户原文
 * @param target 音色
 * @returns 意图
 */
function intent(text: string, target: AgentIntent["target"]): AgentIntent {
  return {
    goal: "repair",
    target,
    constraints: [],
    scope: "full",
    sectionId: null,
    rangeStartSample: null,
    rangeEndSample: null,
    referenceId: null,
    userText: text,
  };
}

/**
 * 构造处理结果。
 *
 * @param before 处理前
 * @param after 处理后
 * @returns 结果
 */
function resultOf(
  before: ReturnType<typeof measurementFixture>,
  after: ReturnType<typeof measurementFixture>,
): ProcessResult {
  return {
    samples: [new Float32Array(8), new Float32Array(8)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: before,
    metricsAfter: after,
    warnings: [],
    deterministicFingerprint: "fp",
  };
}

/** 测试宿主。 */
interface Harness {
  readonly input: DirectRunnerInput;
  readonly session: Ref<AgentSession>;
  readonly busy: Ref<boolean>;
  readonly error: Ref<string | null>;
  readonly lastEvaluation: Ref<AgentEvaluation | null>;
  readonly machine: AgentStateMachine;
  readonly messages: string[];
  readonly cards: string[];
  readonly audits: string[];
}

/**
 * 构造运行器宿主。
 *
 * @param applyParams 参数应用实现
 * @param params 初始参数
 * @returns 宿主
 */
function harness(
  applyParams: (next: ParamState) => Promise<ProcessResult>,
  params: ParamState = createDefaultState(),
): Harness {
  const session = ref(createSession(params));
  const busy = ref(false);
  const error = ref<string | null>(null);
  const lastEvaluation = ref<AgentEvaluation | null>(null);
  const pending = ref<AgentPendingRequest | null>(null);
  const machine = createStateMachine("proposing");
  const messages: string[] = [];
  const cards: string[] = [];
  const audits: string[] = [];
  const logStage = (to: AgentStage, reason: string): void => {
    if (canTransition(machine.stage, to)) {
      machine.transition(to, reason, 0);
    }
  };
  const returnToIdle = (reason: string): void => {
    for (const stage of ["planning", "proposing", "awaiting_approval", "idle"] as AgentStage[]) {
      if (machine.stage === "idle") {
        return;
      }
      if (canTransition(machine.stage, stage)) {
        logStage(stage, reason);
      }
    }
  };
  const input: DirectRunnerInput = {
    deps: {
      getParams: () => params,
      applyParams,
      restoreParams: (previous: ParamState) => {
        Object.assign(params, previous);
      },
      getResultFingerprint: () => "fp",
      chain: "product",
      nextId: () => "txn-1",
      now: () => "2026-01-01T00:00:00.000Z",
    },
    session,
    busy,
    error,
    lastEvaluation,
    pending,
    machine,
    pushMessage: (role, text) => {
      messages.push(text);
      session.value = appendMessage(session.value, { role, text, turnIndex: 0 });
    },
    addCard: (tool, status, argsSummary, resultSummary, errorCode) => {
      cards.push(`${tool}:${status}:${errorCode ?? ""}:${argsSummary}:${resultSummary}`);
    },
    logStage,
    returnToIdle,
    audit: (action: AgentAuditAction, detail: string, transactionId: string | null) => {
      audits.push(`${action}:${detail}:${transactionId ?? ""}`);
    },
    nextId: () => "txn-1",
    now: () => "2026-01-01T00:00:00.000Z",
  };
  return { input, session, busy, error, lastEvaluation, machine, messages, cards, audits };
}

/**
 * 构造一条历史事务（用于验证错误文案中的前序计数）。
 *
 * @returns 事务
 */
function priorTransaction(): AgentTransaction {
  const entry: AgentAuditEntry = {
    id: "audit-0",
    timestamp: "2026-01-01T00:00:00.000Z",
    actor: "agent",
    action: "apply",
    detail: "前序",
    transactionId: "txn-0",
  };
  return {
    transactionId: "txn-0",
    source: "agent",
    beforeParams: createDefaultState(),
    afterParams: createDefaultState(),
    beforeResultFingerprint: null,
    afterResultFingerprint: "fp",
    changeSet: [],
    startedAt: "2026-01-01T00:00:00.000Z",
    appliedAt: "2026-01-01T00:00:00.000Z",
    undoAvailable: true,
    evaluation: null,
    auditEntries: [entry],
    iteration: 0,
  };
}

describe("直接执行的异步边界", () => {
  const goal = resolveGoal(intent("响度 -16 LUFS", "loudness"), createDefaultState());
  const patch = { "loudness.targetLufs": -15 };
  const met = resultOf(measurementFixture(), measurementFixture({ lufs: -16 }));

  it("第二轮失败只恢复第二轮，轨迹和卡片共享步骤及耗时", async () => {
    const state = createDefaultState();
    let count = 0;
    const test = harness(async (next) => {
      Object.assign(state, next);
      if (++count === 2) throw new Error("第二轮失败");
      return resultOf(measurementFixture(), measurementFixture({ lufs: -17 }));
    }, state);
    const card = vi.fn(test.input.addCard);
    await createDirectRunner({ ...test.input, addCard: card }).execute(goal, patch);
    expect(state["loudness.targetLufs"]?.value).toBe(-15);
    expect(test.session.value.transactions).toHaveLength(1);
    expect(test.session.value.toolTrace).toMatchObject([
      { stepId: "apply_params", ok: true, errorCode: null },
      { stepId: "iteration-2", ok: false, errorCode: "AGENT_TOOL_FAILED" },
    ]);
    test.session.value.toolTrace.forEach(({ tool, argsSummary, resultSummary, errorCode, stepId, durationMs }, i) => {
      expect(card.mock.calls[i]).toEqual([
        tool,
        i ? "failed" : "ok",
        argsSummary,
        resultSummary,
        errorCode,
        { stepId, durationMs },
      ]);
    });
  });

  it("第三轮改善后触及参数上限，不误报连续无改善", async () => {
    const state = createDefaultState();
    let round = 0;
    const test = harness(async (next) => {
      Object.assign(state, next);
      const after = measurementFixture({ lufs: -17, truePeakDbtp: ++round < 3 ? 0 : -2 });
      return resultOf(measurementFixture({ lufs: -24 }), after);
    }, state);
    test.input.deps.gateway = { ...createOfflineAgentConfig(), maxIterations: 4 };
    const outcome = await createDirectRunner(test.input).execute(goal, { "loudness.targetLufs": -11 });
    expect(outcome?.transactions).toHaveLength(3);
    expect(test.messages.join("")).toContain("没有可继续应用的参数变更");
  });

  it("同步写入参数后抛错，按写入后的版本恢复", async () => {
    let revision = 0;
    const test = harness(() => {
      revision++;
      throw new Error("同步失败");
    });
    const restoreParams = vi.fn();
    const deps = { ...test.input.deps, restoreParams, getParamScope: () => String(revision) };
    await createDirectRunner({ ...test.input, deps }).execute(goal, patch);
    expect(restoreParams).toHaveBeenCalledWith(createDefaultState());
    expect(test.error.value).toBe("AGENT_TOOL_FAILED");
  });

  it("宿主自行取消会回到空闲，不发布成功结果", async () => {
    const test = harness(async () => {
      throw new DOMException("取消", "AbortError");
    });
    expect((await createDirectRunner(test.input).execute(goal, patch))?.stopped).toBe("cancelled");
    expect(test.machine.stage).toBe("idle");
    expect(test.error.value).toBeNull();
    expect(test.cards).toEqual([]);
  });

  it.each([true, false])("停止后异步回滚失败仅在原会话报告，清空=%s", async (clear) => {
    const test = harness(async () => met);
    const restoreParams = vi.fn(async () => {
      throw new Error("恢复失败");
    });
    const runner = createDirectRunner({ ...test.input, deps: { ...test.input.deps, restoreParams } });
    const running = runner.execute(goal, patch);
    runner.stop(clear);
    expect(await running).toBeNull();
    expect(restoreParams).toHaveBeenCalledTimes(clear ? 0 : 1);
    expect(test.error.value).toBe(clear ? null : "AGENT_ROLLBACK_FAILED");
    expect(test.session.value.toolTrace).toHaveLength(clear ? 0 : 1);
    expect(test.messages.join("")).not.toContain("已回滚");
  });

  it.each([true, false])("处理中手动修改后不提交旧结果或覆盖新参数，拒绝=%s", async (reject) => {
    let scope = 0;
    const test = harness(async () => {
      await Promise.resolve();
      scope++;
      if (reject) throw new Error("旧请求失败");
      return met;
    });
    const restoreParams = vi.fn();
    const deps = { ...test.input.deps, restoreParams, getParamScope: () => String(scope) };
    const outcome = await createDirectRunner({ ...test.input, deps }).execute(goal, patch);
    expect(outcome?.stopped).toBe("cancelled");
    expect(restoreParams).not.toHaveBeenCalled();
    expect(test.session.value.transactions).toEqual([]);
    expect(test.messages.join("")).not.toContain("已回滚");
  });

  it("读取参数异常也结束运行，不误报已回滚", async () => {
    const test = harness(async () => met);
    const deps = {
      ...test.input.deps,
      getParams: () => {
        throw new Error("读取失败");
      },
    };
    test.busy.value = true;
    expect(await createDirectRunner({ ...test.input, deps }).execute(goal, patch)).toBeNull();
    expect(test.error.value).toBe("AGENT_TOOL_FAILED");
    expect(test.busy.value).toBe(false);
    expect(test.messages.join("")).not.toContain("已回滚");
  });
});

describe("Agent 直接执行运行器", () => {
  it("首轮达标：写入事务、评估、审计与完成阶段", async () => {
    const before = measurementFixture({ lufs: -24, truePeakDbtp: -2 });
    const after = measurementFixture({ lufs: -16, truePeakDbtp: -1.2 });
    const test = harness(async () => resultOf(before, after));
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("响度 -16 LUFS", "loudness"), createDefaultState());
    const outcome = await runner.execute(goal, { "loudness.targetLufs": -15 });
    expect(outcome?.stopped).toBe("met");
    expect(test.session.value.transactions).toHaveLength(1);
    expect(test.lastEvaluation.value?.success).toBe("met");
    expect(test.busy.value).toBe(false);
    expect(test.messages.join(" ")).toContain("已达标");
    expect(test.cards[0]).toContain("apply_params:ok");
    expect(test.session.value.auditLog.length).toBeGreaterThan(0);
    expect(test.machine.log.at(-1)?.to).toBe("done");
  });

  it("连续无改善：提示停止迭代并给出后续建议", async () => {
    const before = measurementFixture({ mudDb: 8, harshDb: 6 });
    const after = measurementFixture({ mudDb: 8, harshDb: 6 });
    const state = createDefaultState();
    const test = harness(async (next) => {
      Object.assign(state, next);
      return resultOf(before, after);
    }, state);
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("更清晰", "clarity"), createDefaultState());
    const outcome = await runner.execute(goal, { "eq.step": 0.9 });
    expect(outcome?.stopped).toBe("no_improvement");
    const joined = test.messages.join(" ");
    expect(joined).toContain("连续两轮无改善，已停止迭代。");
    expect(joined).toContain("可继续手动调整参数");
  });

  it("参数震荡：提示震荡并记录错误码", async () => {
    const before = measurementFixture({ mudDb: 8, harshDb: 6 });
    const after = measurementFixture({ mudDb: 8, harshDb: 6 });
    const test = harness(async () => resultOf(before, after));
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("更清晰", "clarity"), createDefaultState());
    // 初始补丁与首轮建议完全一致，下一轮会回到同一补丁。
    const outcome = await runner.execute(goal, {
      "eq.step": 0.9,
      "deEsser.enabled": true,
      "deEsser.rangeDb": -5,
    });
    expect(outcome?.stopped).toBe("oscillation");
    expect(test.error.value).toBe("AGENT_OSCILLATION");
    expect(test.messages.join(" ")).toContain("检测到参数震荡，已停止迭代。");
  });

  it("达到最大迭代次数：提示停止", async () => {
    const before = measurementFixture({ lufs: -24, lra: 8 });
    const afters = [
      measurementFixture({ lufs: -28, truePeakDbtp: -0.5, lra: 1 }),
      measurementFixture({ lufs: -23, truePeakDbtp: -0.5, lra: 1 }),
      measurementFixture({ lufs: -23, truePeakDbtp: -1.2, lra: 1 }),
    ];
    const state = createDefaultState();
    let index = 0;
    const test = harness(async (next) => {
      Object.assign(state, next);
      const after = afters[Math.min(index, afters.length - 1)] ?? before;
      index += 1;
      return resultOf(before, after);
    }, state);
    test.input.deps.gateway = { ...createOfflineAgentConfig(), maxIterations: 3 };
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("广播播出", "loudness"), createDefaultState());
    const outcome = await runner.execute(goal, { "loudness.targetLufs": -15 });
    expect(outcome?.stopped).toBe("max_iterations");
    expect(test.messages.join(" ")).toContain("达到最大迭代次数，已停止。");
  });

  it("并发提交：旧令牌结果被丢弃，不写入会话", async () => {
    const before = measurementFixture({ lufs: -24, truePeakDbtp: -2 });
    const after = measurementFixture({ lufs: -16, truePeakDbtp: -1.2 });
    const state = createDefaultState();
    const releases: Array<() => void> = [];
    let calls = 0;
    const test = harness(
      (next) =>
        new Promise<ProcessResult>((resolve) => {
          Object.assign(state, next);
          calls += 1;
          if (calls === 1) {
            releases.push(() => resolve(resultOf(before, after)));
          } else {
            resolve(resultOf(before, after));
          }
        }),
      state,
    );
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("响度 -16 LUFS", "loudness"), createDefaultState());
    const first = runner.execute(goal, { "loudness.targetLufs": -15 });
    await Promise.resolve();
    await Promise.resolve();
    const second = runner.execute(goal, { "loudness.targetLufs": -14 });
    const secondOutcome = await second;
    releases.forEach((release) => release());
    const firstOutcome = await first;
    expect(secondOutcome?.stopped).toBe("met");
    expect(firstOutcome).toBeNull();
    expect(test.session.value.transactions).toHaveLength(1);
    expect(test.messages.filter((text) => text.startsWith("已达标（置信度"))).toHaveLength(1);
    expect(test.busy.value).toBe(false);
    // 旧运行的回滚不得覆盖新运行已应用的参数。
    expect(state["loudness.targetLufs"]?.value).toBe(-14);
  });

  it("执行失败：回滚并说明前序事务仍可撤销", async () => {
    const test = harness(async () => {
      throw new Error("处理器崩溃");
    });
    test.session.value = {
      ...test.session.value,
      transactions: [priorTransaction()],
    };
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("响度 -16 LUFS", "loudness"), createDefaultState());
    const outcome = await runner.execute(goal, { "loudness.targetLufs": -15 });
    expect(outcome).toBeNull();
    expect(test.error.value).toBe("AGENT_TOOL_FAILED");
    expect(test.audits.some((entry) => entry.startsWith("error:"))).toBe(true);
    expect(test.cards[0]).toContain("failed");
    const joined = test.messages.join(" ");
    expect(joined).toContain("本轮已回滚到执行前参数");
    expect(joined).toContain("前序 1 条事务仍可单独撤销");
  });

  it("补丁未改变参数：不进入 executing，直接回到 idle", async () => {
    const test = harness(async () => resultOf(measurementFixture(), measurementFixture()));
    const runner = createDirectRunner(test.input);
    const goal = resolveGoal(intent("更清晰", "clarity"), createDefaultState());
    const outcome = await runner.execute(goal, {});
    expect(outcome?.stopped).toBe("no_improvement");
    expect(outcome?.evaluation).toBeNull();
    expect(test.session.value.transactions).toHaveLength(0);
    expect(test.messages.join(" ")).toContain("参数已经是目标值，无需调整。");
    expect(test.machine.stage).toBe("idle");
    expect(test.machine.log.every((entry) => entry.to !== "executing")).toBe(true);
  });
});
