import { describe, expect, it } from "vitest";
import { studioFixture } from "./studio-transaction-fixture";
import { useAgent } from "../../../src/app/useAgent";
import { evaluateGoal, proposeIterationPatch } from "../../../src/core/agent/goals";
import { loudnessRequest } from "../../../src/core/agent/loudness";
import { planSkillTurn } from "../../../src/core/agent/skills/registry";
import { createOfflineAgentConfig } from "../../../src/core/llm/gateway";
import { createDefaultState } from "../../../src/core/params/defaults";
import { measurementFixture } from "./measurement-fixture";

const before = measurementFixture({ lufs: -10.2 });
const preserve = "loudness.preserveInput";
const level = "loudness.targetLufs";

async function host(online: boolean) {
  const studio = await studioFixture({ initial: { [preserve]: false }, inputLufs: -10.2 });
  const measurement = studio.deps.getMeasurement()!;
  const content = JSON.stringify({
    reply: "调整音频",
    goal: { type: "loudness", target: { lufs: -20 }, tolerance: { lufs: 0.3 }, constraints: [], measurable: true },
    plan: {
      mode: "confirm",
      steps: [
        {
          tool: "apply_params",
          stepId: "s1",
          reason: "调整",
          requiresApproval: false,
          args: { params: { [level]: -20, [preserve]: false, "loudness.normalize": false, "eq.step": 0.9 } },
        },
      ],
    },
  });
  const agent = useAgent({
    ...studio.deps,
    gateway: { ...createOfflineAgentConfig(), enabled: online, model: "custom:11111111-2222-4333-8444-555555555555" },
    fetchImpl: async () => Response.json({ choices: [{ message: { role: "assistant", content } }] }),
  });
  agent.setExecutionMode("confirm");
  return { agent, measurement, preview: () => studio.preview(agent).summary.patch };
}

describe("按当前请求决定响度保护", () => {
  it.each([
    "增强电音底鼓",
    "优化现场声场，不要降低响度",
    "控制齿音",
    "预留转码真峰值",
    "只设置真峰值 −2 dBTP",
    "流媒体只限制峰值",
    "为流媒体预留编码余量",
    "去掉播客底噪",
  ])("%s 使用输入下限", (text) => {
    const action = planSkillTurn(text, before, createDefaultState(), "product")!.action!;
    expect(action.patch[preserve]).toBe(true);
    expect(action.patch[level]).toBeUndefined();
    expect(action.goal.target.lufs).toBeUndefined();
    expect(action.goal.target.lufsMin).toBe(before.lufs);
    for (const [lufs, passed] of [
      [-9, true],
      [-10.5, true],
      [-10.6, false],
    ] as const) {
      const result = evaluateGoal(action.goal, before, { ...before, lufs, truePeakDbtp: -3 }, "tx", 0);
      expect(result.metrics.find((m) => m.metric === "lufs")?.passed).toBe(passed);
    }
  });

  it.each([
    ["对齐广播响度", -23],
    ["对齐流媒体响度", -14],
    ["设置 −18.5 LKFS 和 −2 dBTP", -18.5],
  ] as const)("%s 使用明确交付目标", (text, expected) => {
    const action = planSkillTurn(text, before, createDefaultState(), "product")!.action!;
    expect(action.patch).toMatchObject({ [preserve]: false, [level]: expected });
    expect(action.goal.target.lufs).toBe(expected);
    expect(action.goal.target.lufsMin).toBeUndefined();
  });

  it.each([true, false])("普通增强从上轮交付恢复保护，在线模式 %s", async (online) => {
    const { agent, measurement, preview } = await host(online);
    await agent.submit("处理得更清晰，不要降低响度");
    const patch = preview();
    const goal = agent.goal.value!;
    expect(patch[preserve]).toBe(true);
    expect(patch[level]).toBeUndefined();
    expect(patch["loudness.normalize"]).not.toBe(false);
    expect(goal.target.lufsMin).toBe(measurement.lufs);
    expect(goal.target.lufs).toBeUndefined();
    if (online) {
      expect(agent.mode.value).toBe("online");
      expect(agent.session.value.plan?.steps[0]?.args.params).toEqual(patch);
    }
    const result = evaluateGoal(goal, before, { ...before, lufs: -9, truePeakDbtp: 0 }, "tx", 0);
    expect(proposeIterationPatch(result, createDefaultState())[level]).toBeUndefined();
  });

  it.each([true, false])("明确降低优先于模型与默认值，在线模式 %s", async (online) => {
    for (const [text, expected] of [
      ["响度降到 −22.5 LUFS", -22.5],
      ["降低整体音量 3 dB", -13],
    ] as const) {
      const { agent, preview } = await host(online);
      await agent.submit(text);
      expect(preview()).toMatchObject({
        [preserve]: false,
        [level]: expected,
        "loudness.normalize": true,
      });
      expect(agent.goal.value?.target.lufs).toBe(expected);
      expect(agent.activeRound.value).toMatchObject({
        equalLoudnessGroup: false,
        equalLoudnessReason: "LOUDNESS_MODE",
      });
    }
  });

  it("未指定降幅时尊重明确降低音量的请求和模型的较低目标", async () => {
    const { agent, preview } = await host(true);
    await agent.submit("音量调小一点");
    expect(preview()).toMatchObject({ [preserve]: false, [level]: -20 });
  });

  it.each(["降低底噪", "压低真峰值到 -2 dBTP", "别降低音量", "不要把响度调到 -20 LUFS", "当前 -10 LUFS，提升清晰度"])(
    "%s 不授权降低",
    (text) => {
      expect(loudnessRequest(text, -10).preserve).toBe(true);
    },
  );
});
