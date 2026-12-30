import { describe, expect, it } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { studioFixture } from "./studio-transaction-fixture";

const request = "把声音处理到 -14 LUFS";
describe("useAgent 试听与全曲提交", () => {
  it("可逆参数先试听，提交后自动评估并支持撤销", async () => {
    const host = await studioFixture();
    const agent = useAgent(host.deps);
    await agent.submit(request);
    const tx = await host.commit(agent);
    expect(agent.lastEvaluation.value?.success, agent.lastEvaluation.value?.reasons.join(" ")).toMatch(/met|partial/);
    expect(Math.abs(host.pipeline.state.value.processResult!.metricsAfter.lufs + 14)).toBeLessThanOrEqual(0.3);
    expect(agent.session.value.messages.some((message) => message.text.includes("完成真实复测"))).toBe(true);
    expect(agent.undoCommitted(tx.transactionId).ok).toBe(true);
    expect(host.restoreParams).toHaveBeenCalledTimes(1);
    expect(host.getParams()).toEqual(host.before);
    expect(agent.transactions.value[0]?.undoAvailable).toBe(false);
    expect(agent.session.value.messages.some((message) => message.text.includes("已撤销本次全曲修改"))).toBe(true);
  });
  it("只读请求不修改参数", async () => {
    const host = await studioFixture();
    const agent = useAgent(host.deps);
    await agent.submit("帮我诊断一下");
    host.expectUnchanged(agent);
    expect(
      agent.session.value.messages.some(
        (message) => message.text.includes("离线模式") || message.text.includes("诊断"),
      ),
    ).toBe(true);
  });
  it("confirm 模式等待确认，拒绝无副作用，确认后执行", async () => {
    const host = await studioFixture();
    const agent = useAgent(host.deps);
    agent.setExecutionMode("confirm");
    await agent.submit(request);
    const rejected = host.preview(agent);
    await agent.rejectRound("none");
    expect(agent.rounds.value.at(-1)?.rejected).toBe(true);
    expect(agent.busy.value).toBe(false);
    expect(agent.session.value.messages.some((message) => message.text.includes("本轮挑战不再作为最终方案"))).toBe(
      true,
    );
    expect((await agent.commitCandidate(rejected.id)).ok).toBe(false);
    host.expectUnchanged(agent);
    await agent.submit(request);
    await host.commit(agent);
  });
  it("停止后中止执行且保留已有结果", async () => {
    const host = await studioFixture();
    const agent = useAgent(host.deps);
    await agent.submit(request);
    const tx = await host.commit(agent);
    const previous = host.pipeline.state.value.processResult;
    const pending = agent.submit("把声音处理到 -18 LUFS");
    expect(agent.busy.value).toBe(true);
    agent.stop();
    await pending;
    expect(agent.busy.value).toBe(false);
    expect(host.pipeline.state.value.processResult).toBe(previous);
    expect(host.record).toHaveBeenCalledTimes(1);
    expect(agent.transactions.value.map((t) => t.transactionId)).toEqual([tx.transactionId]);
    expect(agent.session.value.messages.some((message) => message.text.includes("已停止"))).toBe(true);
  });
  it("清空会话保留执行模式", async () => {
    const agent = useAgent((await studioFixture()).deps);
    agent.setExecutionMode("confirm");
    agent.clear();
    expect(agent.session.value.messages).toHaveLength(0);
    expect(agent.executionMode.value).toBe("confirm");
    expect(agent.transactions.value).toHaveLength(0);
  });
});
