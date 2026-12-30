import { loudnessRequest, planLoudness } from "../../core/agent/loudness";
import { planSkillTurn } from "../../core/agent/skills/registry";
import type { AgentGoalSpec } from "../../core/agent/types";
import { planOfflinePreview, singlePlan, type OfflinePlanInput } from "./local-rules";

export function describeIntent(input: OfflinePlanInput) {
  const { text, measurement, chain, baseParams } = input;
  // 测量子句提供证据，不应把后续调音目标改成响度交付或编码限峰。
  const actionText = text.replace(
    /(?:测量?|检测|查看|分析)[^，。；,\n]*(?:响度|真峰值|LUFS|dBTP)[^，。；,\n]*[，。；,\n]/gi,
    "",
  );
  const skill = planSkillTurn(actionText || text, measurement, baseParams, chain);
  const level = loudnessRequest(text, measurement?.lufs);
  const goal: AgentGoalSpec = skill?.action?.goal ?? {
    type: level.preserve ? "custom" : "loudness",
    target: {},
    tolerance: {},
    priority: "primary",
    userText: text,
    constraints: ["no_nan", "no_clipping", "no_output_over_1"],
    measurable: !level.preserve,
  };
  // 在线仅提供事实与用户明确的交付限制。只有离线或经允许的网络降级才准备本机版本。
  function localPlan() {
    if (
      skill?.action &&
      (["program-delivery", "codec-headroom"].includes(skill.action.goal.skillId ?? "") || input.explicitSkillId)
    ) {
      return singlePlan(skill.message, skill.action.patch, null, null, 0);
    }
    if (level.lufs !== undefined) {
      const patch: Record<string, unknown> = {};
      planLoudness(goal, patch, measurement?.lufs);
      return singlePlan(`按 ${level.lufs} LUFS 准备片段试听，正式交付以全曲复测为准。`, patch, null, null, 0);
    }
    if (/放大弱声|小声的地方|弱声|轻声.*提升/.test(text)) {
      const value = Number(baseParams["dynamics.maxBoostDb"]?.value ?? 0);
      return singlePlan(
        "轻微提高弱声补偿，请注意背景声是否也被抬高。",
        { "dynamics.enabled": true, "dynamics.maxBoostDb": value + 1 },
        null,
        null,
        0,
      );
    }
    const plan = planOfflinePreview(input);
    if (!plan.steps.length && !plan.directionId && skill)
      return singlePlan(skill.message, skill.action?.patch ?? {}, null, null, 0);
    return plan;
  }
  const greeting = skill && !skill.skill && skill.message.startsWith("你好，") ? skill.message : null;
  const diagnosis = measurement
    ? `诊断结果已在工作台显示。全曲综合响度 ${measurement.lufs.toFixed(2)} LUFS，真峰值 ${measurement.truePeakDbtp.toFixed(2)} dBTP。`
    : "";
  const explanation = /解释|说明/.test(text) ? "在参数面板中选择模块，可查看控制值、单位和影响。" : "";
  return { goal, localPlan, greeting, advice: skill?.message || explanation || diagnosis };
}
