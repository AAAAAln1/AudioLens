/**
 * 确定性参数规划：意图 → 首轮参数补丁（无需 LLM）。
 *
 * 只产出已注册且在当前处理链可用的参数；所有值仍需经宿主 schema 校验。
 */
import type { ProcessChain } from "../core/process/chain-profile";
import { isParamAvailable } from "../core/params/consumers";
import type { ParamState } from "../core/params/types";
import { proposeParams } from "../core/agent/planner";
import type { AgentGoalSpec, AgentIntent } from "../core/agent/types";

/**
 * 构造首轮参数补丁。
 *
 * @param intent 意图
 * @param target 目标
 * @param baseParams 当前参数
 * @param chain 处理链
 * @returns 参数补丁
 */
export function buildInitialPatch(
  intent: AgentIntent,
  target: AgentGoalSpec,
  baseParams: ParamState,
  chain: ProcessChain,
): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(baseParams)) {
    base[key] = entry.value;
  }
  const raw = proposeParams(intent, base);
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isParamAvailable(key, chain)) {
      patch[key] = value;
    }
  }
  if (target.type === "loudness" || target.type === "broadcast") {
    patch["loudness.enabled"] = true;
    patch["loudness.normalize"] = true;
    const lufsTarget = target.target["lufs"];
    if (lufsTarget !== undefined) {
      patch["loudness.targetLufs"] = lufsTarget;
    }
    const tpTarget = target.target["truePeakDbtp"];
    if (tpTarget !== undefined) {
      patch["loudness.targetTruePeakDbtp"] = tpTarget;
    }
  } else if (target.type === "clarity") {
    patch["eq.enabled"] = true;
    patch["deEsser.enabled"] = true;
  } else if (target.type === "noise") {
    patch["denoise.enabled"] = true;
  } else if (target.type === "deess") {
    patch["deEsser.enabled"] = true;
  } else if (target.type === "warmth") {
    patch["eq.enabled"] = true;
  }
  return patch;
}

/**
 * 构造兜底意图（LLM 只给出目标但缺少意图时使用）。
 *
 * @param text 用户原文
 * @returns 意图
 */
export function fallbackIntent(text: string): AgentIntent {
  return {
    goal: "repair",
    target: "naturalness",
    constraints: [],
    scope: "full",
    sectionId: null,
    rangeStartSample: null,
    rangeEndSample: null,
    referenceId: null,
    userText: text,
  };
}
