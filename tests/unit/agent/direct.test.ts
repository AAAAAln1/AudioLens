import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import {
  computeChangeSet,
  directTransactionId,
  runDirectLoop,
  detectOscillation,
} from "../../../src/core/agent/direct";
import { resolveGoal } from "../../../src/core/agent/goals";
import type { AgentGoalSpec, AgentIntent } from "../../../src/core/agent/types";
import { AudioLensError } from "../../../src/core/errors";
import { measurementFixture } from "./measurement-fixture";
import { AGENT_CONFIG_LIMITS } from "../../../src/core/llm/limits";

/**
 * 构造意图。
 *
 * @param text 文本
 * @param target 音色
 * @returns 意图
 */
function intent(text: string, target: AgentIntent["target"] = "loudness"): AgentIntent {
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
 * @param fingerprint 指纹
 * @returns 结果
 */
function processResult(
  before: ReturnType<typeof measurementFixture>,
  after: ReturnType<typeof measurementFixture>,
  fingerprint = "fp",
): ProcessResult {
  return {
    samples: [new Float32Array(16), new Float32Array(16)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: before,
    metricsAfter: after,
    warnings: [],
    deterministicFingerprint: fingerprint,
  };
}

/**
 * 构造直接执行宿主。
 *
 * @param goal 目标
 * @param afters 每轮处理后测量
 * @param initial 初始参数
 * @returns 宿主与状态
 */
function host(goal: AgentGoalSpec, afters: ReturnType<typeof measurementFixture>[], initial = createDefaultState()) {
  let params = initial;
  const before = measurementFixture({ lufs: -24, mudDb: 8, harshDb: 6 });
  let index = 0;
  let counter = 0;
  const restores: ParamState[] = [];
  const evaluations: number[] = [];
  return {
    restores,
    evaluations,
    get state(): ParamState {
      return params;
    },
    deps: {
      getParams: (): ParamState => params,
      getResultFingerprint: (): string | null => (index === 0 ? null : `fp-${index - 1}`),
      applyParams: async (next: ParamState): Promise<ProcessResult> => {
        params = next;
        const after = afters[Math.min(index, afters.length - 1)] ?? before;
        index += 1;
        return processResult(before, after, `fp-${index}`);
      },
      restoreParams: (previous: ParamState): void => {
        restores.push(previous);
        params = previous;
      },
      nextTransactionId: (): string => {
        counter += 1;
        return `txn-${counter}`;
      },
      now: (): string => "2026-01-01T00:00:00.000Z",
    },
    goal,
  };
}

describe("Agent 直接执行闭环", () => {
  it("首轮达标：生成事务、变更集与评估", async () => {
    const goal = resolveGoal(intent("响度 -16 LUFS", "loudness"), createDefaultState());
    const fixture = host(goal, [measurementFixture({ lufs: -16, truePeakDbtp: -1.2 })]);
    const outcome = await runDirectLoop({
      goal,
      initialPatch: { "loudness.targetLufs": -15 },
      host: fixture.deps,
    });
    expect(outcome.stopped).toBe("met");
    expect(outcome.transactions).toHaveLength(1);
    expect(outcome.transactions[0]?.changeSet.some((change) => change.key === "loudness.targetLufs")).toBe(true);
    expect(outcome.transactions[0]?.undoAvailable).toBe(true);
    expect(outcome.transactions[0]?.auditEntries.length).toBeGreaterThanOrEqual(2);
    expect(fixture.restores).toHaveLength(0);
  });

  it("未达标时迭代，第二轮达标", async () => {
    const goal = resolveGoal(intent("响度 -16 LUFS", "loudness"), createDefaultState());
    const fixture = host(goal, [
      measurementFixture({ lufs: -20, truePeakDbtp: -1.2 }),
      measurementFixture({ lufs: -16, truePeakDbtp: -1.2 }),
    ]);
    const outcome = await runDirectLoop({
      goal,
      initialPatch: { "loudness.targetLufs": -15 },
      host: fixture.deps,
    });
    expect(outcome.stopped).toBe("met");
    expect(outcome.transactions.length).toBe(2);
    expect(outcome.transactions[1]?.iteration).toBe(1);
  });

  it("连续无改善时停止，不宣称成功", async () => {
    const goal = resolveGoal(intent("更清晰", "clarity"), createDefaultState());
    const fixture = host(goal, [
      measurementFixture({ mudDb: 8, harshDb: 6 }),
      measurementFixture({ mudDb: 8, harshDb: 6 }),
      measurementFixture({ mudDb: 8, harshDb: 6 }),
    ]);
    const outcome = await runDirectLoop({
      goal,
      initialPatch: { "eq.step": 0.9 },
      host: fixture.deps,
    });
    expect(outcome.stopped).toBe("no_improvement");
    expect(outcome.evaluation?.success).not.toBe("met");
    expect(outcome.transactions.length).toBeGreaterThanOrEqual(2);
    expect(outcome.messages.join(" ")).toContain("部分达标");
  });

  it("执行失败自动回滚并抛错", async () => {
    const goal = resolveGoal(intent("更响", "loudness"), createDefaultState());
    const initial = createDefaultState();
    let restored: ParamState | null = null;
    const failingHost = {
      getParams: (): ParamState => initial,
      getResultFingerprint: (): string | null => null,
      applyParams: async (): Promise<ProcessResult> => {
        throw new AudioLensError("WORKER_ERROR", "处理失败");
      },
      restoreParams: (previous: ParamState): void => {
        restored = previous;
      },
      nextTransactionId: (): string => "txn-fail",
      now: (): string => "2026-01-01T00:00:00.000Z",
    };
    await expect(
      runDirectLoop({ goal, initialPatch: { "loudness.targetLufs": -15 }, host: failingHost }),
    ).rejects.toBeInstanceOf(AudioLensError);
    expect(restored).not.toBeNull();
  });

  it("震荡检测：补丁回到两轮前且评分未提升", () => {
    const history = [
      { patch: { "eq.step": 0.9 }, score: 0.5 },
      { patch: { "eq.step": 0.95 }, score: 0.45 },
    ];
    expect(detectOscillation(history, { "eq.step": 0.9 }, 0.49)).toBe(true);
    expect(detectOscillation(history, { "eq.step": 0.9 }, 0.6)).toBe(false);
    expect(detectOscillation(history, { "eq.step": 0.97 }, 0.4)).toBe(false);
    expect(directTransactionId("txn-1", 2)).toBe("txn-1-3");
  });
});

describe("直接执行阶段与事务边界", () => {
  const goal = resolveGoal(intent("响度 -16 LUFS"), createDefaultState());
  const initialPatch = { "loudness.targetLufs": -15 };
  const missed = measurementFixture({ lufs: -17, truePeakDbtp: 0 });
  const partial = measurementFixture({ lufs: -17 });
  const met = measurementFixture({ lufs: -16 });

  it("真实执行四轮，只有下一轮可执行时才报告迭代", async () => {
    expect(AGENT_CONFIG_LIMITS.maxIterations.max).toBeGreaterThan(3);
    const fixture = host(goal, [missed, missed, partial, met]);
    const events: string[] = [];
    const outcome = await runDirectLoop({
      goal,
      initialPatch,
      maxIterations: 4,
      host: {
        ...fixture.deps,
        applyParams: async (params) => {
          events.push("apply");
          return fixture.deps.applyParams(params);
        },
      },
      onStage: (stage, round) => events.push(`${stage}-${round}`),
      onTransaction: (tx) => events.push(`commit-${tx.iteration}`),
    });
    expect(outcome.stopped).toBe("met");
    expect(outcome.transactions).toHaveLength(4);
    expect(events).toEqual(
      [1, 2, 3, 4].flatMap((round) => [
        `executing-${round}`,
        "apply",
        `measuring-${round}`,
        `evaluating-${round}`,
        `commit-${round - 1}`,
        ...(round < 4 ? [`iterating-${round}`] : []),
      ]),
    );
  });

  it.each([
    [0, 1, "max_iterations"],
    [2.9, 2, "max_iterations"],
    [4, 3, "no_improvement"],
  ] as const)("轮数 %s 遵循下限、取整及连续无改善早停", async (maxIterations, rounds, stopped) => {
    const fixture = host(goal, [missed]);
    const stages: string[] = [];
    const outcome = await runDirectLoop({
      goal,
      initialPatch,
      maxIterations,
      host: fixture.deps,
      onStage: (stage) => stages.push(stage),
    });
    expect(outcome.stopped).toBe(stopped);
    expect(outcome.transactions).toHaveLength(rounds);
    expect(stages.at(-1)).toBe("evaluating");
  });

  it("补丁震荡优先于连续无改善，第三轮后不再执行", async () => {
    const fixture = host(goal, [partial, measurementFixture({ lufs: -15 }), partial, met]);
    const outcome = await runDirectLoop({ goal, initialPatch, maxIterations: 4, host: fixture.deps });
    expect(outcome).toMatchObject({ stopped: "oscillation", errorCode: "AGENT_OSCILLATION" });
    expect(outcome.transactions).toHaveLength(3);
  });

  it.each([
    { samples: [] },
    { samples: [new Float32Array([NaN])] },
    { samples: [new Float32Array([1.1])] },
    { samples: [new Float32Array(2), new Float32Array(1)] },
    { deterministicFingerprint: " " },
    { sampleRate: 0 },
    { metricsBefore: measurementFixture({ lufs: Infinity }) },
    { metricsAfter: measurementFixture({ truePeakDbtp: NaN }) },
  ])("非法 DSP 输出 #%# 在评估前回滚", async (invalid) => {
    const fixture = host(goal, [met]);
    const initial = fixture.state;
    const stages: string[] = [];
    await expect(
      runDirectLoop({
        goal,
        initialPatch,
        host: {
          ...fixture.deps,
          applyParams: async (params) => ({ ...(await fixture.deps.applyParams(params)), ...invalid }),
        },
        onStage: (stage) => stages.push(stage),
        onTransaction: () => stages.push("commit"),
      }),
    ).rejects.toMatchObject({ code: "PROCESS_OUTPUT_INVALID" });
    expect(stages).toEqual(["executing", "measuring"]);
    expect(fixture.restores).toEqual([initial]);
    expect(fixture.state).toEqual(initial);
  });

  it("等待回滚期间收到取消，恢复完成后返回取消", async () => {
    const fixture = host(goal, [met]);
    const controller = new AbortController();
    const deps = {
      ...fixture.deps,
      applyParams: async () => Promise.reject(new Error("处理失败")),
      restoreParams: async () => controller.abort(),
    };
    const outcome = await runDirectLoop({ goal, initialPatch, host: deps, signal: controller.signal });
    expect(outcome).toMatchObject({ stopped: "cancelled", transactions: [], messages: [] });
  });

  it("评估结果含非有限目标时拒绝提交", async () => {
    const fixture = host(goal, [met]);
    await expect(
      runDirectLoop({
        goal: { ...goal, target: { ...goal.target, lufs: NaN } },
        initialPatch,
        host: fixture.deps,
      }),
    ).rejects.toMatchObject({ code: "AGENT_EVALUATION_FAILED" });
    expect(fixture.restores).toEqual([createDefaultState()]);
  });

  it("提交后取消保留本轮事务，不再发布达标消息", async () => {
    const fixture = host(goal, [met]);
    const controller = new AbortController();
    const outcome = await runDirectLoop({
      goal,
      initialPatch,
      host: fixture.deps,
      signal: controller.signal,
      onTransaction: () => controller.abort(),
    });
    expect(outcome).toMatchObject({ stopped: "cancelled", messages: [] });
    expect(outcome.transactions).toHaveLength(1);
    expect(fixture.restores).toHaveLength(0);
  });

  it("第二轮评估异常只撤销本轮，保留上轮评估和参数", async () => {
    const fixture = host(goal, [partial, met]);
    const committed: ParamState[] = [];
    const badGoal = {
      ...goal,
      get tolerance() {
        if (committed.length) throw new Error("读取容差失败");
        return goal.tolerance;
      },
    };
    await expect(
      runDirectLoop({
        goal: badGoal,
        initialPatch,
        host: fixture.deps,
        maxIterations: 2,
        onTransaction: (tx) => committed.push(tx.afterParams),
      }),
    ).rejects.toMatchObject({ code: "AGENT_EVALUATION_FAILED", message: "读取容差失败" });
    expect(committed).toHaveLength(1);
    expect(fixture.restores).toEqual(committed);
    expect(fixture.state).toEqual(committed[0]);
  });

  it.each(["executing", "measuring", "evaluating", "iterating"])("在 %s 取消时只回滚未提交写入", async (at) => {
    const fixture = host(goal, [partial, met]);
    const controller = new AbortController();
    const stages: string[] = [];
    const outcome = await runDirectLoop({
      goal,
      initialPatch,
      host: fixture.deps,
      signal: controller.signal,
      maxIterations: 2,
      onStage: (stage) => {
        stages.push(stage);
        if (stage === at) controller.abort();
      },
    });
    expect(stages.at(-1)).toBe(at);
    expect(outcome.stopped).toBe("cancelled");
    expect(outcome.transactions).toHaveLength(at === "iterating" ? 1 : 0);
    expect(outcome.evaluation).toBe(outcome.transactions[0]?.evaluation ?? null);
    expect(fixture.restores).toHaveLength(at === "measuring" || at === "evaluating" ? 1 : 0);
    expect(fixture.state).toEqual(outcome.transactions[0]?.afterParams ?? createDefaultState());
  });

  it.each([true, false])("处理中止时回滚，即使宿主拒绝请求（拒绝=%s）", async (reject) => {
    const fixture = host(goal, [met]);
    const controller = new AbortController();
    const outcome = await runDirectLoop({
      goal,
      initialPatch,
      signal: controller.signal,
      host: {
        ...fixture.deps,
        applyParams: async (params) => {
          const result = await fixture.deps.applyParams(params);
          controller.abort();
          if (reject) throw new Error("处理中断");
          return result;
        },
      },
    });
    expect(outcome).toMatchObject({ stopped: "cancelled", transactions: [], evaluation: null });
    expect(fixture.restores).toEqual([createDefaultState()]);
  });

  it.each(["PROCESS_ABORTED", "WORKER_ERROR"] as const)("%s 后回滚失败优先报告，保留两次异常", async (code) => {
    const fixture = host(goal, [met]);
    const messages: string[] = [];
    await expect(
      runDirectLoop({
        goal,
        initialPatch,
        onMessage: (text) => messages.push(text),
        host: {
          ...fixture.deps,
          applyParams: async () => {
            throw new AudioLensError(code, "原始错误");
          },
          restoreParams: async () => {
            throw new Error("无法恢复");
          },
        },
      }),
    ).rejects.toMatchObject({ code: "AGENT_ROLLBACK_FAILED", details: { originalCode: code } });
    expect(messages.join("")).toMatch(/回滚失败.*无法恢复.*原始错误/);
    expect(messages.join("")).not.toContain("已回滚");
  });
});

describe("Agent 直接执行边界", () => {
  it("预中止信号直接返回 cancelled 且不产生事务", async () => {
    const goal = resolveGoal(intent("响度 -16 LUFS"), createDefaultState());
    const fixture = host(goal, [measurementFixture({ lufs: -16 })]);
    const controller = new AbortController();
    controller.abort();
    const outcome = await runDirectLoop({
      goal,
      initialPatch: { "loudness.targetLufs": -15 },
      host: fixture.deps,
      signal: controller.signal,
    });
    expect(outcome.stopped).toBe("cancelled");
    expect(outcome.transactions).toHaveLength(0);
  });

  it("空补丁或补丁未改变参数时返回 no_improvement", async () => {
    const goal = resolveGoal(intent("响度 -16 LUFS"), createDefaultState());
    const fixture = host(goal, [measurementFixture({ lufs: -16 })]);
    const empty = await runDirectLoop({ goal, initialPatch: {}, host: fixture.deps });
    expect(empty.stopped).toBe("no_improvement");
    const current = fixture.state["loudness.targetLufs"]?.value;
    const same = await runDirectLoop({
      goal,
      initialPatch: { "loudness.targetLufs": current },
      host: fixture.deps,
    });
    expect(same.stopped).toBe("no_improvement");
  });

  it.each(["unknown.param", "constructor", "__proto__"])("未知参数键 %s 整单拒绝", async (key) => {
    const goal = resolveGoal(intent("响度 -16 LUFS"), createDefaultState());
    const fixture = host(goal, [measurementFixture({ lufs: -16 })]);
    await expect(
      runDirectLoop({ goal, initialPatch: { [key]: 1, "loudness.targetLufs": -15 }, host: fixture.deps }),
    ).rejects.toMatchObject({ code: "PARAM_INVALID" });
    expect(fixture.state).toEqual(createDefaultState());
  });

  it("applyParams 抛出非 Error 时包装为 AGENT_TOOL_FAILED", async () => {
    const goal = resolveGoal(intent("响度 -16 LUFS"), createDefaultState());
    const params = createDefaultState();
    const failing = {
      getParams: (): ParamState => params,
      getResultFingerprint: (): string | null => null,
      applyParams: (): Promise<ProcessResult> => Promise.reject("boom"),
      restoreParams: (): void => undefined,
      nextTransactionId: (): string => "txn-boom",
      now: (): string => "2026-01-01T00:00:00.000Z",
    };
    await expect(
      runDirectLoop({ goal, initialPatch: { "loudness.targetLufs": -15 }, host: failing }),
    ).rejects.toMatchObject({ code: "AGENT_TOOL_FAILED" });
  });

  it("自定义目标无迭代建议时停止", async () => {
    const goal = resolveGoal(intent("随便调一下", "naturalness"), createDefaultState());
    expect(goal.type).toBe("custom");
    const fixture = host(goal, [measurementFixture(), measurementFixture(), measurementFixture()]);
    const outcome = await runDirectLoop({ goal, initialPatch: { "eq.step": 0.9 }, host: fixture.deps });
    expect(outcome.stopped).toBe("no_improvement");
    expect(outcome.transactions).toHaveLength(1);
  });

  it("变更集对缺失键与 undefined 输出 null", () => {
    const changes = computeChangeSet(
      { a: { value: 1, source: "user", reason: null } },
      { b: { value: 2, source: "user", reason: null } },
    );
    expect(changes).toEqual([
      { key: "a", from: 1, to: null },
      { key: "b", from: null, to: 2 },
    ]);
    const undefinedValue = computeChangeSet(
      { c: { value: undefined, source: "user", reason: null } },
      { c: { value: 1, source: "user", reason: null } },
    );
    expect(undefinedValue[0]?.from).toBeNull();
  });
});
