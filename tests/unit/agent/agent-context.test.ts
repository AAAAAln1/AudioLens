import { describe, expect, it, vi } from "vitest";
import { ref, watch } from "vue";
import { createDialogue, consultationMessages, fitMessages, safeText } from "../../../src/app/agent-context";
import { useAgent } from "../../../src/app/useAgent";
import { createOfflineAgentConfig, type GatewayMessage } from "../../../src/core/llm/gateway";
import { createDefaultState } from "../../../src/core/params/defaults";
import { measurementFixture } from "./measurement-fixture";

const apply = {
  tool: "apply_params",
  stepId: "adjust",
  requiresApproval: false,
  args: { params: { "loudness.targetLufs": -14 } },
  reason: "调整响度",
};
const download = { tool: "export_audio", stepId: "export", requiresApproval: true, args: {}, reason: "导出" };

function answer(plan?: unknown) {
  const content = JSON.stringify({ reply: "建议按目标调整", plan });
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
}

function setup() {
  const modelScope = ref("one");
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => answer());
  const exportAudio = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const applyParams = vi.fn(async () => ({
    samples: [new Float32Array(48000), new Float32Array(48000)],
    sampleRate: 48000,
    metricsBefore: measurementFixture({ lufs: -24 }),
    metricsAfter: measurementFixture({ lufs: -14, truePeakDbtp: -1.2 }),
    stages: [],
    warnings: [],
    deterministicFingerprint: "audio-result",
  }));
  const agent = useAgent({
    gateway: {
      ...createOfflineAgentConfig(),
      enabled: true,
      model: "custom:11111111-2222-4333-8444-555555555555",
      maxRetries: 0,
      maxIterations: 1,
    },
    getModelScope: () => modelScope.value,
    getFileName: () => "private.wav",
    getMeasurement: () => measurementFixture({ lufs: -24 }),
    getParams: createDefaultState,
    getResultFingerprint: () => null,
    restoreParams: vi.fn(),
    chain: "product",
    fetchImpl,
    exportAudio,
    applyParams,
  });
  const sent = (): GatewayMessage[] => JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body)).messages;
  return { agent, modelScope, fetchImpl, exportAudio, applyParams, sent };
}

describe("模型上下文与执行结果", () => {
  it("保留最近六对完整问答，修复请求最多十六条", () => {
    const dialogue = createDialogue();
    const current = consultationMessages("继续");
    dialogue.prepare("a", current);
    for (let i = 0; i < 9; i++) dialogue.remember("a", `问题${i}`, `回复${i}`);
    const batch = dialogue.prepare("a", current);
    expect(batch).toHaveLength(14);
    expect(batch[1]?.content).toBe("问题3");
    expect(batch.at(-1)).toEqual(current[1]);
    const repair: GatewayMessage[] = [
      { role: "assistant", content: "错误" },
      { role: "user", content: "修复" },
    ];
    const repaired = fitMessages([batch[0]!, ...batch.slice(1, 3), ...batch.slice(1), ...repair], true);
    expect(repaired).toEqual([...batch, ...repair]);
    expect(repaired).toHaveLength(16);
    expect(repaired.slice(-3)).toEqual([batch.at(-1), ...repair]);
    expect(dialogue.prepare("b", current)).toEqual(current);
    dialogue.remember("a", "已失效", "旧回复");
    expect(dialogue.prepare("b", current)).toEqual(current);
  });

  it("按中文 UTF-8 字节数裁掉旧问答，超长当前问题直接拒绝", () => {
    const current = consultationMessages("本轮问题");
    const old: GatewayMessage[] = [
      { role: "user", content: "声".repeat(16000) },
      { role: "assistant", content: "旧回复" },
    ];
    expect(fitMessages([current[0]!, ...old, current[1]!])).toEqual(current);
    expect(() => fitMessages(consultationMessages("声".repeat(16000)))).toThrow("内容过长");
  });

  it("输入和历史回复过滤本地路径、常见密钥及令牌", async () => {
    const { agent, sent } = setup();
    const privateText =
      "C:\\audio\\private.wav /home/local/private.wav oc_sk_FAKE_demo Bearer FAKE_demo sk-FAKE123 token=FAKE";
    expect(safeText(privateText)).not.toMatch(/private|FAKE/);
    await agent.submit(privateText, true);
    await agent.submit("下一问", true);
    expect(JSON.stringify(sent())).not.toMatch(/private|FAKE/);
    expect(sent()[1]?.content).toBe(safeText(privateText));
  });

  it("切换模型配置、只读模式或清空会话时隔离历史", async () => {
    const { agent, sent, modelScope } = setup();
    await agent.submit("如何选采样率", true);
    await agent.submit("上一问呢", true);
    expect(sent()).toHaveLength(4);
    modelScope.value = "two";
    await agent.submit("换模型了", true);
    expect(sent()).toHaveLength(2);
    await agent.submit("解释采样率");
    expect(sent()).toHaveLength(2);
    expect(JSON.stringify(sent())).not.toContain("private.wav");
    agent.clear();
    await agent.submit("再解释一下");
    expect(sent()).toHaveLength(2);
  });

  it("失败和停止不写入历史，进度切换沿用本轮开始时间", async () => {
    const { agent, sent, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await agent.submit("失败", true);
    fetchImpl.mockImplementationOnce(() => new Promise<Response>(() => {}));
    const waiting = agent.submit("取消", true);
    expect(agent.progress.value?.stage).toBe("request");
    agent.stop();
    expect(agent.progress.value).toBeNull();
    await waiting;
    const stages: string[] = [];
    const starts = new Set<number>();
    const stop = watch(
      agent.progress,
      (value) => {
        if (value) {
          stages.push(value.stage);
          starts.add(value.startedAt);
        }
      },
      { flush: "sync" },
    );
    await agent.submit("继续", true);
    stop();
    expect(stages).toEqual(["understanding", "request", "proposing"]);
    expect(starts.size).toBe(1);
    expect(sent()).toHaveLength(2);
    expect(agent.progress.value).toBeNull();
  });

  it.each([true, false])("调音确认 %s 后只记录成功事务，撤销后清空", async (approve) => {
    const { agent, fetchImpl, sent, applyParams } = setup();
    fetchImpl.mockResolvedValueOnce(answer({ mode: "confirm", steps: [apply] }));
    await agent.submit("调整响度");
    expect(agent.pending.value).not.toBeNull();
    if (approve) await agent.approve();
    else agent.reject();
    await agent.submit("解释响度");
    expect(applyParams).toHaveBeenCalledTimes(approve ? 1 : 0);
    expect(sent()).toHaveLength(approve ? 4 : 2);
    if (approve) {
      expect(JSON.parse(sent()[2]!.content).summary).toMatchObject({
        changed: ["loudness.targetLufs"],
        after: { lufs: -14 },
      });
      agent.undo(agent.transactions.value[0]!.transactionId);
      await agent.submit("解释撤销");
      expect(sent()).toHaveLength(2);
    }
  });

  it("混合写入与导出不得申请导出旧结果", async () => {
    const { agent, fetchImpl, exportAudio, applyParams } = setup();
    fetchImpl.mockResolvedValueOnce(answer({ mode: "confirm", steps: [apply, download] }));
    await agent.submit("调整响度后导出");
    expect(agent.error.value).toBe("AGENT_APPROVAL_REQUIRED");
    expect(agent.approvals.value).toEqual([]);
    expect(applyParams).not.toHaveBeenCalled();
    expect(exportAudio).not.toHaveBeenCalled();
  });

  it.each([true, false])("导出成功 %s 后只记录一次最终轨迹，清理等待卡片", async (ok) => {
    const { agent, fetchImpl, exportAudio } = setup();
    fetchImpl.mockResolvedValueOnce(answer({ mode: "confirm", steps: [download] }));
    if (!ok) exportAudio.mockRejectedValueOnce(new Error("private-error"));
    await agent.submit("导出当前音频");
    const token = agent.approvals.value[0]!.token;
    await Promise.all([agent.approveDestructive(token), agent.approveDestructive(token)]);
    expect(exportAudio).toHaveBeenCalledTimes(1);
    expect(agent.session.value.toolTrace).toHaveLength(1);
    const trace = agent.session.value.toolTrace[0]!;
    expect(trace).toMatchObject({ stepId: "export", ok, errorCode: ok ? null : "AGENT_TOOL_FAILED" });
    expect(trace.durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(trace)).not.toContain("private-error");
    expect(agent.toolCards.value.some((card) => card.status === "pending")).toBe(false);
    expect(agent.busy.value).toBe(false);
  });

  it("过期导出不影响之后已完成的问答", async () => {
    const { agent, fetchImpl, sent } = setup();
    fetchImpl.mockResolvedValueOnce(answer({ mode: "confirm", steps: [download] }));
    await agent.submit("导出当前音频");
    agent.approvals.value = agent.approvals.value.map((entry) => ({ ...entry, expiresAt: 0 }));
    await agent.submit("解释音量");
    await agent.submit("解释音量差异");
    expect(sent()).toHaveLength(4);
    expect(sent()[1]?.content).toBe("解释音量");
    expect(agent.toolCards.value.some((card) => card.status === "pending")).toBe(false);
  });
});
