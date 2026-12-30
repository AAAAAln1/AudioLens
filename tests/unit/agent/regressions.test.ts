// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import App from "../../../src/App.vue";
import AgentChat from "../../../src/ui/components/AgentChat.vue";
import { installCanvasMock } from "../ui/canvas-mock";
import { useAgent } from "../../../src/app/useAgent";
import { mergeParamState, mergeParamStateChecked, runDirectLoop } from "../../../src/core/agent/direct";
import { evaluateGoal, resolveGoal } from "../../../src/core/agent/goals";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import type { AgentIntent } from "../../../src/core/agent/types";
import { measurementFixture } from "./measurement-fixture";
import { studioFixture } from "./studio-transaction-fixture";

let canvasMock: ReturnType<typeof installCanvasMock>;

beforeEach(() => {
  canvasMock = installCanvasMock();
});

afterEach(() => {
  canvasMock.restore();
});

/**
 * 构造意图。
 *
 * @returns 意图
 */
function intent(): AgentIntent {
  return {
    goal: "repair",
    target: "loudness",
    constraints: [],
    scope: "full",
    sectionId: null,
    rangeStartSample: null,
    rangeEndSample: null,
    referenceId: null,
    userText: "更响",
  };
}

describe("BUG-01 撤销后参数与结果一致", () => {
  it("撤销事务时使处理结果失效并提示重新处理", async () => {
    const host = await studioFixture();
    const agent = useAgent(host.deps);
    await agent.submit("把声音处理到 -14 LUFS");
    const transaction = await host.commit(agent);
    expect(agent.undoCommitted(transaction.transactionId).ok).toBe(true);
    expect(host.invalidateResult).toHaveBeenCalledTimes(1);
    expect(host.pipeline.state.value.resultStale).toBe(true);
    expect(host.pipeline.identity.canExport.value).toBe(false);
    expect(agent.session.value.messages.some((message) => message.text.includes("已标记失效"))).toBe(true);
  });
});

describe("BUG-02/03 安全约束严格化", () => {
  it("处理后仍有削波时 no_clipping 不通过", () => {
    const goal = resolveGoal(intent(), createDefaultState());
    const evaluation = evaluateGoal(
      goal,
      measurementFixture({ lufs: -24, clipping: { count: 5, longestRun: 2, ratio: 0.01 } }),
      measurementFixture({ lufs: -16, clipping: { count: 2, longestRun: 1, ratio: 0.005 } }),
      "txn",
      0,
    );
    expect(evaluation.guardrails.find((entry) => entry.name === "no_clipping")?.passed).toBe(false);
    expect(evaluation.success).not.toBe("met");
  });

  it("峰值超过 0 dBFS 时 no_output_over_1 不通过", () => {
    const goal = resolveGoal(intent(), createDefaultState());
    const evaluation = evaluateGoal(
      goal,
      measurementFixture({ lufs: -24, peakDb: -1 }),
      measurementFixture({ lufs: -16, peakDb: 0.02, truePeakDbtp: -1.2 }),
      "txn",
      0,
    );
    expect(evaluation.guardrails.find((entry) => entry.name === "no_output_over_1")?.passed).toBe(false);
    expect(evaluation.success).not.toBe("met");
  });
});

describe("BUG-04 非法参数不再静默丢弃", () => {
  it("未知键与非法值进入拒绝清单", () => {
    const base = createDefaultState();
    const merged = mergeParamStateChecked(base, {
      "unknown.param": 1,
      "loudness.targetLufs": -999,
      "loudness.enabled": true,
    });
    expect(merged.rejected.map((entry) => entry.key)).toEqual(["unknown.param", "loudness.targetLufs"]);
    expect(merged.state["loudness.enabled"]?.value).toBe(true);
    expect(() => mergeParamState(base, { "unknown.param": 1 })).toThrowError(/PARAM_INVALID|参数补丁被拒绝/);
  });
});

describe("BUG-05 多轮失败提示准确", () => {
  it("第二轮失败时说明仅本轮回滚、前序事务仍可撤销", async () => {
    const goal = resolveGoal({ ...intent(), userText: "更清晰", target: "clarity" }, createDefaultState());
    let calls = 0;
    let params = createDefaultState();
    const messages: string[] = [];
    const host = {
      getParams: (): ParamState => params,
      getResultFingerprint: (): string | null => "fp",
      applyParams: async (next: ParamState): Promise<ProcessResult> => {
        calls += 1;
        params = next;
        if (calls >= 2) {
          throw new Error("处理器崩溃");
        }
        return {
          samples: [new Float32Array(8)],
          sampleRate: 48000,
          stages: [],
          metricsBefore: measurementFixture({ mudDb: 8, harshDb: 6 }),
          metricsAfter: measurementFixture({ mudDb: 8, harshDb: 6 }),
          warnings: [],
          deterministicFingerprint: "fp",
        };
      },
      restoreParams: (previous: ParamState): void => {
        params = previous;
      },
      nextTransactionId: (): string => `txn-${calls}`,
      now: (): string => "2026-01-01T00:00:00.000Z",
    };
    await expect(
      runDirectLoop({
        goal,
        initialPatch: { "eq.step": 0.9 },
        host,
        onMessage: (text) => messages.push(text),
      }),
    ).rejects.toThrowError();
    const joined = messages.join(" ");
    expect(joined).toContain("本轮执行失败");
    expect(joined).toContain("前序事务的可撤销记录仍保留");
  });
});

describe("BUG-06 窄屏只挂载一个 AgentChat", () => {
  it("360px 下 Agent 栏只有一个实例", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 360 });
    window.localStorage.clear();
    const wrapper = mount(App, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.findAllComponents(AgentChat)).toHaveLength(1);
    expect(wrapper.findAll('[aria-label="Agent 栏"]')).toHaveLength(1);
    wrapper.unmount();
  });
});
