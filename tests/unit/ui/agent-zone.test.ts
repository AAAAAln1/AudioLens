// @vitest-environment jsdom
/**
 * Agent 专属区：模板只填不发、清空会话二次确认、审批过期、错误标题映射、
 * 阶段条映射、待确认计数与补丁建议条。
 */
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick, toRaw } from "vue";
import { describe, expect, it, vi } from "vitest";
import AgentChat, { countPending } from "../../../src/ui/components/AgentChat.vue";
import AgentZoneColumn from "../../../src/ui/layout/AgentZoneColumn.vue";
import AuditionWaveform, { waveformPath } from "../../../src/ui/components/agent/AuditionWaveform.vue";
import AuditionChange from "../../../src/ui/components/agent/AuditionChange.vue";
import { previewProgress } from "../../../src/app/agent-vnext/studio-views";
import AgentPatchBar from "../../../src/ui/components/AgentPatchBar.vue";
import AgentStageBar, { stageLabelKey, stageSegment } from "../../../src/ui/components/agent/AgentStageBar.vue";
import AgentApprovalCards from "../../../src/ui/components/agent/AgentApprovalCards.vue";
import { studioFixture } from "../agent/agent-ui-fixture";
import type { AgentStage } from "../../../src/core/agent/types";
import type { AgentApprovalRequest } from "../../../src/app/agent-approval";
import type { DiagnosisReport } from "../../../src/core/diagnose/types";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "../agent/measurement-fixture";

// 离线交互用例需要可用轮次，独立于本机配置的会话上限。
vi.mock("../../../config/agent.json", async (importOriginal) => {
  const config = await importOriginal<typeof import("../../../config/agent.json")>();
  return { default: { ...config.default, maxTurns: 4 } };
});

const DIAGNOSIS: DiagnosisReport = {
  schemaVersion: 1,
  findings: [],
  repairableCount: 0,
  irreversibleCount: 0,
  unrepairableCount: 0,
  recommendedOrder: [],
  summaryCode: "HEALTHY",
};

/**
 * 构造最小处理结果。
 *
 * @returns 处理结果
 */
function processResult(): ProcessResult {
  return {
    samples: [new Float32Array(16), new Float32Array(16)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurementFixture(),
    metricsAfter: measurementFixture(),
    warnings: [],
    deterministicFingerprint: "fixture-fingerprint",
  };
}

/**
 * 挂载 AgentChat（已诊断状态）。
 *
 * @param wait 控制试听处理完成时间
 * @returns 组件与桩
 */
function mountChat(wait?: () => Promise<ProcessResult>) {
  const studio = studioFixture(wait);
  const apply = vi.fn(async () => processResult());
  const wrapper = mount(AgentChat, {
    attachTo: document.body,
    props: {
      diagnosis: DIAGNOSIS,
      ...studio.props,
      fileName: "classroom.wav",
      applyParams: apply,
      restoreParams: () => undefined,
      getResultFingerprint: () => "fixture-fingerprint",
    },
  });
  return { wrapper, applyParams: apply, ...studio };
}

async function commitFirst(wrapper: ReturnType<typeof mountChat>["wrapper"]) {
  await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
  await wrapper.get('[data-testid="agent-apply-whole"]').trigger("click");
  await flushPromises();
}

/**
 * 按文本查找按钮。
 *
 * @param root 查询根节点
 * @param label 文本
 * @returns 按钮元素
 */
function buttonByText(root: ParentNode, label: string): HTMLElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === label);
}

/**
 * 读取输入框当前值。
 *
 * @param wrapper 组件
 * @returns 文本
 */
function inputValue(wrapper: ReturnType<typeof mount>): string {
  return (wrapper.get("#agent-input").element as HTMLTextAreaElement).value;
}

/**
 * 构造审批请求。
 *
 * @param overrides 覆盖字段
 * @returns 审批请求
 */
function approval(overrides: Partial<AgentApprovalRequest> = {}): AgentApprovalRequest {
  const nowMs = Date.now();
  return {
    token: "tok-1",
    tool: "export_audio",
    args: { format: "wav" },
    argsHash: "hash",
    summary: "导出 WAV（format=wav）",
    requestedAt: new Date(nowMs).toISOString(),
    expiresAt: nowMs + 60_000,
    consumed: false,
    decision: null,
    ...overrides,
  };
}

describe("Agent 专属区", () => {
  it("宿主列向聊天组件原样传递支持取消的应用回调", async () => {
    const applyParams = vi.fn(async () => processResult());
    const studio = studioFixture();
    const wrapper = mount(AgentZoneColumn, {
      props: {
        width: 360,
        collapsed: false,
        wide: true,
        applyParams,
        restoreParams: vi.fn(),
        getResultFingerprint: () => null,
        ...studio.props,
      },
    });
    try {
      await vi.waitFor(() => expect(wrapper.findComponent(AgentChat).exists()).toBe(true));
      const chat = wrapper.getComponent(AgentChat);
      expect(chat.props("applyParams")).toBe(applyParams);
      expect(toRaw(chat.props("previewService"))).toBe(studio.props.previewService);
      expect(toRaw(chat.props("commitPort"))).toBe(studio.props.commitPort);
    } finally {
      wrapper.unmount();
    }
  });

  it("试听、选择和全曲提交保持隔离", async () => {
    const studio = studioFixture();
    const wrapper = mount(AgentChat, {
      props: {
        diagnosis: DIAGNOSIS,
        ...studio.props,
        applyParams: vi.fn(async () => processResult()),
        restoreParams: vi.fn(),
        getResultFingerprint: () => null,
      },
    });
    await wrapper.get("#agent-input").setValue("让声音更清晰一点");
    await buttonByText(wrapper.element, "发送")!.click();
    await flushPromises();
    expect(studio.process).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="agent-apply-whole"]').exists()).toBe(false);
    await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
    expect(studio.commitChosen).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="agent-apply-whole"]').trigger("click");
    await flushPromises();
    expect(studio.commitChosen).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("即时进度覆盖旧阶段，按起始时间计时并在结束后释放定时器", async () => {
    vi.useFakeTimers();
    const progress = { stage: "request", label: "等待响应", attempt: 2, startedAt: Date.now() - 59000 };
    const wrapper = mount(AgentStageBar, { props: { busy: true, stage: "idle", progress } });
    try {
      expect(wrapper.attributes("data-stage")).toBe("request");
      expect(wrapper.text()).toContain("等待响应");
      expect(wrapper.text()).toContain("第 2 次尝试");
      expect(wrapper.get("time").text()).toBe("0:59");
      await vi.advanceTimersByTimeAsync(1000);
      expect(wrapper.get("time").text()).toBe("1:00");
      await wrapper.setProps({ progress: null, stage: "planning" });
      expect(wrapper.text()).toContain("正在制定方案");
      await wrapper.setProps({ busy: false, progress });
      expect(wrapper.find("time").exists()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("上翻后保留位置，结果和轨迹默认收起，后续问题排在结果下方", async () => {
    let finish!: (result: ProcessResult) => void;
    const gate = new Promise<ProcessResult>((resolve) => {
      finish = resolve;
    });
    const { wrapper } = mountChat(() => gate);
    try {
      const host = wrapper.get(".agent-zone__scroll");
      Object.defineProperties(host.element, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } });
      const input = wrapper.get("#agent-input");
      await input.setValue("增强电音底鼓");
      await input.trigger("keydown.enter");
      await flushPromises();
      expect(host.element.scrollTop).toBe(900);
      host.element.scrollTop = 120;
      await host.trigger("scroll");
      finish(processResult());
      await flushPromises();
      expect(host.element.scrollTop).toBe(120);
      expect(wrapper.get('[data-testid="agent-candidate-details"]').attributes("open")).toBeUndefined();
      await commitFirst(wrapper);
      expect(host.element.scrollTop).toBe(120);
      expect(wrapper.get(".agent-txn__details").attributes("open")).toBeUndefined();
      expect(wrapper.get(".agent-tools").attributes("open")).toBeUndefined();
      expect(wrapper.get(".agent-txn").text()).toContain("transient.attackDb");
      await wrapper.get(".agent-zone__latest").trigger("click");
      expect(host.element.scrollTop).toBe(900);
      await input.setValue("技能列表");
      await input.trigger("keydown.enter");
      await flushPromises();
      const text = wrapper.get(".agent-messages").text();
      expect(text.indexOf("技能列表")).toBeGreaterThan(text.indexOf("transient.attackDb"));
    } finally {
      wrapper.unmount();
    }
  });

  it("试听波形取双声道峰值，方向键移动 100 毫秒，同轨道不重复取样", async () => {
    const left = new Float32Array(96);
    const right = left.slice();
    right[3] = -0.8;
    expect(waveformPath([left])).toBe("");
    expect(waveformPath([left, right])).toBe("M9 2h2v36h-2z");
    const getAudio = vi.fn(() => [left, right]);
    const wave = mount(AuditionWaveform, {
      props: { track: "original", getAudio, position: 0, duration: 48000, sampleRate: 48000, timeText: "0:00" },
    });
    await wave.get("input").trigger("keydown", { key: "ArrowRight" });
    expect(wave.emitted("seek")).toHaveLength(1);
    expect(wave.get("input").element.value).toBe("4800");
    await wave.setProps({ position: 4800 });
    expect(getAudio).toHaveBeenCalledOnce();
    await wave.setProps({ track: "c1" });
    expect(getAudio).toHaveBeenLastCalledWith("c1");
    wave.unmount();
  });

  it("目标曲线只列出改变的频段，技术模式可直接展开", async () => {
    const before = Array(17).fill(0);
    const after = before.slice();
    after[1] = -2;
    const row = mount(AuditionChange, { props: { change: { key: "eq.target", before, after }, technical: false } });
    expect(row.get("details").element.open).toBe(false);
    expect(row.get("details").text()).toContain("40–60 Hz");
    expect(row.get("details").text()).not.toContain("20–40 Hz");
    await row.setProps({ technical: true });
    expect(row.get("details").element.open).toBe(true);
    row.unmount();
    expect(previewProgress({ variant: 2, completedStages: 3, totalStages: 19 })).toContain("方案 2 · 已完成 3/19 步");
  });

  it("处理中可停止，结束后隐藏阶段条", async () => {
    let finish!: (result: ProcessResult) => void;
    const gate = new Promise<ProcessResult>((resolve) => {
      finish = resolve;
    });
    const { wrapper } = mountChat(() => gate);
    try {
      await wrapper.get("#agent-input").setValue("增强电音底鼓");
      await wrapper.get("#agent-input").trigger("keydown.enter");
      await flushPromises();
      expect(wrapper.get(".agent-stage").text()).toContain("正在准备试听");
      buttonByText(wrapper.element, "停止")!.click();
      finish(processResult());
      await flushPromises();
      expect(wrapper.find(".agent-stage").exists()).toBe(false);
      expect(wrapper.text()).toContain("已停止");
      expect(wrapper.find(".agent-txn").exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["更清晰", "别太刺耳", "放大弱声", "去噪声", "看说明"])("离线发送快捷指令 %s", async (label) => {
    const { wrapper, applyParams, process, commitChosen } = mountChat();
    try {
      const button = buttonByText(wrapper.element, label);
      expect(button).toBeDefined();
      button!.click();
      await nextTick();
      await wrapper.get("#agent-input").trigger("keydown.enter");
      await flushPromises();
      expect(applyParams).not.toHaveBeenCalled();
      expect(commitChosen).not.toHaveBeenCalled();
      if (label === "看说明") {
        expect(process).not.toHaveBeenCalled();
        expect(wrapper.text()).toContain("参数面板");
      } else {
        expect(process).toHaveBeenCalled();
        await commitFirst(wrapper);
        expect(commitChosen).toHaveBeenCalledTimes(1);
        expect(wrapper.find('[data-testid^="agent-transaction-"]').exists()).toBe(true);
      }
    } finally {
      wrapper.unmount();
    }
  });

  it("快捷模板只填不发", async () => {
    const { wrapper, applyParams } = mountChat();
    const buttons = wrapper.get('[data-testid="agent-templates"]').findAll("button");
    expect(buttons).toHaveLength(5);
    const templates = [
      ["更清晰", "让声音更清晰一点"],
      ["别太刺耳", "别太刺耳"],
      ["放大弱声", "小声的地方提上来"],
      ["去噪声", "去掉底噪和混响"],
      ["看说明", "解释这个模块在做什么"],
    ] as const;
    for (const [index, button] of buttons.entries()) {
      const [label, prompt] = templates[index]!;
      expect(button.text().trim()).toBe(label);
      expect(button.attributes("aria-label")).toBe(prompt);
      expect(button.attributes("title")).toBe(prompt);
      await button.trigger("click");
      expect(inputValue(wrapper)).toBe(prompt);
    }
    expect(inputValue(wrapper)).toBe("解释这个模块在做什么");
    expect(applyParams).not.toHaveBeenCalled();
    expect(wrapper.findAll("[data-role]")).toHaveLength(0);
    expect(document.activeElement).toBe(wrapper.get("#agent-input").element);
    wrapper.unmount();
  });

  it("清空会话需二次确认，取消无副作用", async () => {
    const { wrapper } = mountChat();
    await wrapper.get("#agent-input").setValue("让声音更清晰一点，别太刺耳");
    const send = buttonByText(wrapper.element, "发送");
    expect(send).toBeDefined();
    send?.click();
    await flushPromises();
    expect(wrapper.findAll("[data-role]").length).toBeGreaterThan(0);

    const clear = buttonByText(wrapper.element, "清空会话");
    expect(clear).toBeDefined();
    clear?.click();
    await nextTick();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    const cancel = buttonByText(document, "取消");
    expect(cancel).toBeDefined();
    cancel?.click();
    await nextTick();
    expect(wrapper.findAll("[data-role]").length).toBeGreaterThan(0);

    buttonByText(wrapper.element, "清空会话")?.click();
    await nextTick();
    const confirm = document.querySelector('[data-testid="agent-clear-confirm"]');
    expect(confirm).not.toBeNull();
    (confirm as HTMLElement).click();
    await flushPromises();
    expect(wrapper.findAll("[data-role]")).toHaveLength(0);
    wrapper.unmount();
  });

  it("审批过期后两个按钮禁用并显示过期文案", async () => {
    const nowMs = Date.now();
    const wrapper = mount(AgentApprovalCards, {
      props: { approvals: [approval({ expiresAt: nowMs - 1000 })], now: nowMs },
    });
    const confirm = wrapper.get('[data-testid="approval-confirm-export_audio"]');
    const reject = wrapper.get('[data-testid="approval-reject-export_audio"]');
    expect(confirm.attributes("disabled")).toBeDefined();
    expect(reject.attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("已过期，请重新发起请求");
    wrapper.unmount();

    const active = mount(AgentApprovalCards, {
      props: { approvals: [approval({ expiresAt: nowMs + 65_000 })], now: nowMs },
    });
    expect(active.get('[data-testid="approval-confirm-export_audio"]').attributes("disabled")).toBeUndefined();
    expect(active.text()).toContain("剩余 1:05");
    await active.get('[data-testid="approval-confirm-export_audio"]').trigger("click");
    expect(active.text()).not.toContain("tok-1");
    expect(active.emitted("confirm")?.[0]).toEqual(["tok-1"]);
    active.unmount();
  });

  it("错误标题按错误码映射，未知码回落「出错了」", async () => {
    const known = mountChat();
    known.commitChosen.mockResolvedValueOnce({ ok: false, code: "PARAM_INVALID", message: "参数越界" });
    await known.wrapper.get("#agent-input").setValue("让声音更清晰一点，别太刺耳");
    buttonByText(known.wrapper.element, "发送")?.click();
    await flushPromises();
    await commitFirst(known.wrapper);
    const alert = known.wrapper.get('.agent-zone__error[role="alert"]');
    expect(alert.text()).toContain("参数不合法");
    expect(alert.text()).toContain("PARAM_INVALID");
    known.wrapper.unmount();

    const unknown = mountChat();
    unknown.commitChosen.mockResolvedValueOnce({ ok: false, code: "UNKNOWN_FAILURE", message: "boom" });
    await unknown.wrapper.get("#agent-input").setValue("让声音更清晰一点，别太刺耳");
    buttonByText(unknown.wrapper.element, "发送")?.click();
    await flushPromises();
    await commitFirst(unknown.wrapper);
    expect(unknown.wrapper.get('.agent-zone__error[role="alert"]').text()).toContain("出错了");
    unknown.wrapper.unmount();
  });

  it("阶段条把 13 态映射到 5 段，仅在执行中显示", () => {
    const mapping: readonly { stage: AgentStage; segment: number }[] = [
      { stage: "idle", segment: 1 },
      { stage: "understanding", segment: 1 },
      { stage: "planning", segment: 2 },
      { stage: "proposing", segment: 2 },
      { stage: "executing", segment: 3 },
      { stage: "applying_destructive", segment: 3 },
      { stage: "measuring", segment: 4 },
      { stage: "evaluating", segment: 4 },
      { stage: "iterating", segment: 4 },
      { stage: "verifying_destructive", segment: 4 },
      { stage: "done", segment: 5 },
      { stage: "awaiting_approval", segment: 0 },
      { stage: "error", segment: 0 },
    ];
    for (const entry of mapping) {
      expect(stageSegment(entry.stage), entry.stage).toBe(entry.segment);
    }
    expect(stageLabelKey("awaiting_approval")).toBe("agent.stage.awaiting");
    expect(stageLabelKey("error")).toBe("agent.stage.error");

    const running = mount(AgentStageBar, { props: { stage: "planning", busy: true } });
    expect(running.attributes("role")).toBe("status");
    expect(running.text()).toContain("正在制定方案");
    expect(running.find("[aria-valuenow]").exists()).toBe(false);
    expect(running.get(".stage-dots").attributes("data-segment")).toBe("2");
    expect(running.findAll(".stage-dots i")).toHaveLength(5);
    running.unmount();

    const idle = mount(AgentStageBar, { props: { stage: "executing", busy: false } });
    expect(idle.find('[role="status"]').exists()).toBe(false);
    idle.unmount();
  });

  it("待确认计数含审批，并在变化时派发 pending-change", async () => {
    const nowMs = Date.now();
    expect(
      countPending(
        2,
        [
          { consumed: false, expiresAt: nowMs + 1000 },
          { consumed: true, expiresAt: nowMs + 1000 },
          { consumed: false, expiresAt: nowMs - 1000 },
        ],
        nowMs,
      ),
    ).toBe(3);

    const { wrapper } = mountChat();
    expect(wrapper.emitted("pending-change")?.[0]).toEqual([0]);
    await wrapper.get('[role="switch"][aria-label="执行前确认"]').trigger("click");
    await wrapper.get("#agent-input").setValue("让声音更清晰一点，别太刺耳");
    buttonByText(wrapper.element, "发送")?.click();
    await flushPromises();
    await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
    expect(wrapper.find('[data-testid="agent-local-diff"]').exists()).toBe(true);
    const rows = wrapper.findAll(".agent-pending__row").length;
    expect(rows).toBeGreaterThan(0);
    const emitted = wrapper.emitted("pending-change") ?? [];

    const vm = wrapper.vm as unknown as { pendingCount: number; pendingChanges: readonly { key: string }[] };
    expect(vm.pendingCount).toBe(0);
    expect(vm.pendingChanges).toHaveLength(0);
    expect(emitted.every(([count]) => count === 0)).toBe(true);
    wrapper.vm.scrollToPending();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="agent-local-diff"]').element);
    await wrapper.vm.rejectPending();
    await flushPromises();
    expect(wrapper.text()).toContain("本轮挑战不再作为最终方案");
    expect(wrapper.emitted("pending-change")?.at(-1)).toEqual([0]);
    expect(wrapper.find(".agent-txn").exists()).toBe(false);
    wrapper.unmount();
  });

  it("补丁建议条最多渲染 3 条差异并派发三个动作", async () => {
    const wrapper = mount(AgentPatchBar, {
      props: {
        open: true,
        changes: [
          { key: "eq.step", label: "EQ 步进", from: "0.850", to: "0.900" },
          { key: "loudness.targetLufs", label: "目标响度", from: "-16.000", to: "-14.000" },
          { key: "filter.deEssAmountDb", label: "齿音抑制", from: "3", to: "4" },
          { key: "dynamics.thresholdDb", label: "压缩阈值", from: "-18", to: "-20" },
        ],
      },
    });
    expect(wrapper.attributes("data-testid")).toBe("agent-patch-bar");
    expect(wrapper.findAll(".agent-patch-bar__row")).toHaveLength(3);
    expect(wrapper.text()).toContain("Agent 建议修改 4 项参数");
    const buttons = wrapper.findAll("button");
    expect(buttons).toHaveLength(3);
    await buttons[0]?.trigger("click");
    await buttons[1]?.trigger("click");
    await buttons[2]?.trigger("click");
    expect(wrapper.emitted("view")).toHaveLength(1);
    expect(wrapper.emitted("apply")).toHaveLength(1);
    expect(wrapper.emitted("reject")).toHaveLength(1);
    wrapper.unmount();

    const closed = mount(AgentPatchBar, { props: { open: false, changes: [] } });
    expect(closed.find('[data-testid="agent-patch-bar"]').exists()).toBe(false);
    closed.unmount();
  });
});
