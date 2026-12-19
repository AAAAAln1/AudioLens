import { describe, expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "./measurement-fixture";

/**
 * 构造处理结果。
 *
 * @param afterLufs 处理后响度
 * @returns 结果
 */
function result(afterLufs = -14): ProcessResult {
  return {
    samples: [new Float32Array(16), new Float32Array(16)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurementFixture({ lufs: -24, truePeakDbtp: -2 }),
    metricsAfter: measurementFixture({ lufs: afterLufs, truePeakDbtp: -1.2 }),
    warnings: [],
    deterministicFingerprint: "use-agent-fp",
  };
}

/**
 * 构造依赖。
 *
 * @param apply 处理实现
 * @returns 依赖与记录
 */
function deps(apply: (params: ParamState) => Promise<ProcessResult> = async () => result()) {
  let params = createDefaultState();
  const restores: ParamState[] = [];
  const applySpy = vi.fn(async (next: ParamState) => {
    params = next;
    return apply(next);
  });
  return {
    restores,
    getParams: (): ParamState => params,
    restoreParams: vi.fn((previous: ParamState) => {
      restores.push(previous);
      params = previous;
    }),
    applyParams: applySpy,
    getResultFingerprint: (): string | null => "previous-fp",
    chain: "product" as const,
    now: (): string => "2026-01-01T00:00:00.000Z",
    nextId: (): string => "txn-test",
  };
}

describe("useAgent 直接执行用例", () => {
  it("可逆参数直接执行、自动评估并支持撤销", async () => {
    const host = deps();
    const agent = useAgent(host);
    await agent.submit("把声音处理到 -14 LUFS");
    expect(host.applyParams).toHaveBeenCalled();
    expect(agent.transactions.value.length).toBe(1);
    expect(agent.lastEvaluation.value?.success).toBe("met");
    expect(agent.session.value.messages.some((message) => message.text.includes("已达标"))).toBe(true);
    const transaction = agent.transactions.value[0];
    expect(transaction?.changeSet.length).toBeGreaterThan(0);
    if (transaction) {
      agent.undo(transaction.transactionId);
      expect(host.restoreParams).toHaveBeenCalled();
      expect(agent.transactions.value[0]?.undoAvailable).toBe(false);
      expect(agent.session.value.messages.some((message) => message.text.includes("已撤销本次修改"))).toBe(true);
    }
  });

  it("只读请求不修改参数", async () => {
    const host = deps();
    const agent = useAgent(host);
    await agent.submit("帮我诊断一下");
    expect(host.applyParams).not.toHaveBeenCalled();
    expect(agent.session.value.messages.some((message) => message.text.includes("诊断结果"))).toBe(true);
  });

  it("confirm 模式等待确认，拒绝无副作用，确认后执行", async () => {
    const host = deps();
    const agent = useAgent(host);
    agent.setExecutionMode("confirm");
    await agent.submit("把声音处理到 -14 LUFS");
    expect(host.applyParams).not.toHaveBeenCalled();
    expect(agent.pending.value).not.toBeNull();
    agent.reject();
    expect(agent.pending.value).toBeNull();
    expect(agent.session.value.stage).toBe("idle");
    expect(agent.session.value.messages.some((message) => message.text.includes("已拒绝"))).toBe(true);
    await agent.submit("把声音处理到 -14 LUFS");
    await agent.approve();
    expect(host.applyParams).toHaveBeenCalled();
    expect(agent.transactions.value.length).toBe(1);
  });

  it("停止后中止执行且保留已有结果", async () => {
    let resolveApply: ((value: ProcessResult) => void) | null = null;
    const host = deps(
      () =>
        new Promise<ProcessResult>((resolve) => {
          resolveApply = resolve;
        }),
    );
    const agent = useAgent(host);
    const pending = agent.submit("把声音处理到 -14 LUFS");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(agent.busy.value).toBe(true);
    agent.stop();
    resolveApply?.(result());
    await pending;
    expect(agent.busy.value).toBe(false);
    expect(agent.session.value.messages.some((message) => message.text.includes("已停止"))).toBe(true);
  });

  it("清空会话保留执行模式", () => {
    const agent = useAgent(deps());
    agent.setExecutionMode("confirm");
    agent.clear();
    expect(agent.session.value.messages).toHaveLength(0);
    expect(agent.executionMode.value).toBe("confirm");
    expect(agent.transactions.value).toHaveLength(0);
  });
});
