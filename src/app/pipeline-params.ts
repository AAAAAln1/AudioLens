/**
 * 流水线参数工具：数值读取、预览参数、补丁合并与提案校验。
 *
 * 所有写入路径都重新执行单值校验与交叉约束校验，非法值直接拒绝。
 */
import { AudioLensError } from "../core/errors";
import { cloneValue, createDefaultState } from "../core/params/defaults";
import { isParamAvailable } from "../core/params/consumers";
import { PARAM_SCHEMA_MAP } from "../core/params/schema/index";
import type { ParamState } from "../core/params/types";
import { validateState, validateValue } from "../core/params/validate";
import type { ProcessChain } from "../core/process/chain-profile";

/**
 * 读取数字参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退值
 * @returns 数字
 */
export function numberParam(params: ParamState, key: string, fallback: number): number {
  const value = params[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 生成预览参数：强制 preview 模式并限制 EQ 轮数。
 *
 * @param params 原参数
 * @returns 预览参数
 */
export function toPreviewParams(params: ParamState): ParamState {
  const next: ParamState = { ...params };
  next["global.processingMode"] = { value: "preview", source: "default", reason: null };
  const iterations = numberParam(params, "eq.iterations", 2);
  if (iterations > 1) {
    next["eq.iterations"] = { value: 1, source: "default", reason: null };
  }
  return next;
}

/**
 * 深拷贝参数状态。
 *
 * @param params 参数
 * @returns 拷贝
 */
export function cloneParamState(params: ParamState): ParamState {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(params)) {
    next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  return next;
}

/** 仅对通过校验的目标补丁联动，显式开关优先，结果与键顺序无关。 */
function finishProposal(
  next: ParamState,
  chain: ProcessChain | null,
  hasTarget: boolean,
  hasMode: boolean,
): ParamState {
  if (chain !== "competition" && hasTarget && !hasMode) {
    next["loudness.preserveInput"] = { value: false, source: "derived", reason: "指定目标响度" };
  }
  const result = validateState(next);
  if (!result.ok) throw new AudioLensError("PARAM_INVALID", result.message);
  return next;
}

/**
 * 将补丁写入参数状态：跳过未知键、不可用键与非法值，最后做交叉约束校验。
 *
 * @param base 基础状态
 * @param proposal 补丁（键到原始值）
 * @param source 参数来源
 * @param chain 处理链；null 表示不按处理链过滤
 * @returns 新状态
 * @throws AudioLensError 交叉约束失败
 */
export function applyProposal(
  base: ParamState,
  proposal: Record<string, unknown>,
  source: "model" | "derived",
  chain: ProcessChain | null,
): ParamState {
  const next = cloneParamState(base);
  let hasTarget = false;
  let hasMode = false;
  for (const [key, value] of Object.entries(proposal)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      continue;
    }
    // 只接受当前处理链真实消费的参数，避免写入死参数。
    if (chain && !isParamAvailable(key, chain)) {
      continue;
    }
    const validation = validateValue(definition, value);
    if (!validation.ok) {
      continue;
    }
    next[key] = { value: cloneValue(value), source, reason: null };
    if (key === "loudness.targetLufs") hasTarget = true;
    if (key === "loudness.preserveInput") hasMode = true;
  }
  return finishProposal(next, chain, hasTarget, hasMode);
}

/**
 * 合并参数补丁并校验，不写入全局状态。
 *
 * @param base 当前参数
 * @param proposal 补丁
 * @returns 合并后的参数状态
 * @throws AudioLensError 合并后违反交叉约束
 */
export function mergeParamState(base: ParamState, proposal: Record<string, unknown>): ParamState {
  return applyProposal(base, proposal, "derived", null);
}

/**
 * 从空状态构建提案参数（意图翻译）。
 *
 * @param proposal 提案（已含理由）
 * @param source 参数来源
 * @param chain 处理链
 * @returns 新状态
 * @throws AudioLensError 交叉约束失败
 */
export function buildProposalState(
  proposal: Readonly<Record<string, { readonly value: unknown; readonly reason: string | null }>>,
  source: "model" | "derived",
  chain: ProcessChain,
  base: ParamState = createDefaultState(),
): ParamState {
  const next = cloneParamState(base);
  let hasTarget = false;
  let hasMode = false;
  for (const [key, entry] of Object.entries(proposal)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      continue;
    }
    if (!isParamAvailable(key, chain)) {
      continue;
    }
    const validation = validateValue(definition, entry.value);
    if (!validation.ok) {
      continue;
    }
    next[key] = { value: cloneValue(entry.value), source, reason: entry.reason };
    if (key === "loudness.targetLufs") hasTarget = true;
    if (key === "loudness.preserveInput") hasMode = true;
  }
  return finishProposal(next, chain, hasTarget, hasMode);
}
