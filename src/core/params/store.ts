/**
 * 参数状态存储：读写、来源、重置、快照与模型提案。
 */
import { AudioLensError } from "../errors";
import { cloneValue, createDefaultState } from "./defaults";
import { PARAM_SCHEMA_MAP } from "./schema/index";
import type { ParamSource, ParamState, ParamValue } from "./types";
import { validateState, validateValue } from "./validate";

export { createDefaultState };

/** 模型提案条目。 */
export interface ModelProposalEntry {
  /** 提议值。 */
  readonly value: unknown;
  /** 中文理由。 */
  readonly reason: string | null;
}

/**
 * 读取参数值。
 *
 * @param state 状态
 * @param key 参数键
 * @returns 参数值
 * @throws AudioLensError 未知键
 */
export function getValue(state: ParamState, key: string): ParamValue {
  const entry = state[key];
  if (!entry) {
    throw new AudioLensError("PARAM_UNKNOWN_KEY", `未知参数键：${key}`);
  }
  return entry;
}

/**
 * 写入参数值，返回新状态（不修改旧状态）。
 *
 * @param state 旧状态
 * @param key 参数键
 * @param value 新值
 * @param source 来源
 * @param reason 理由
 * @returns 新状态
 * @throws AudioLensError 未知键、非法值或交叉约束失败
 */
export function setValue(
  state: ParamState,
  key: string,
  value: unknown,
  source: ParamSource = "user",
  reason: string | null = null,
): ParamState {
  const definition = PARAM_SCHEMA_MAP[key];
  if (!definition) {
    throw new AudioLensError("PARAM_UNKNOWN_KEY", `未知参数键：${key}`);
  }
  const result = validateValue(definition, value);
  if (!result.ok) {
    throw new AudioLensError("PARAM_INVALID", `${key}: ${result.message}`);
  }
  const next: ParamState = { ...state, [key]: { value: cloneValue(value), source, reason } };
  if (key === "loudness.targetLufs" && source === "user") {
    next["loudness.preserveInput"] = { value: false, source: "derived", reason: "手动指定目标响度" };
  }
  const stateResult = validateState(next);
  if (!stateResult.ok) {
    throw new AudioLensError("PARAM_INVALID", stateResult.message);
  }
  return next;
}

/**
 * 恢复单个参数默认值。
 *
 * @param state 状态
 * @param key 参数键
 * @returns 新状态
 * @throws AudioLensError 未知键或恢复后违反交叉约束
 */
export function resetValue(state: ParamState, key: string): ParamState {
  const definition = PARAM_SCHEMA_MAP[key];
  if (!definition) {
    throw new AudioLensError("PARAM_UNKNOWN_KEY", `未知参数键：${key}`);
  }
  const next: ParamState = {
    ...state,
    [key]: { value: cloneValue(definition.default), source: "default", reason: null },
  };
  if (key === "loudness.targetLufs") {
    next["loudness.preserveInput"] = { value: true, source: "default", reason: null };
  }
  const stateResult = validateState(next);
  if (!stateResult.ok) {
    throw new AudioLensError("PARAM_INVALID", stateResult.message);
  }
  return next;
}

/**
 * 恢复全部默认值。
 *
 * @returns 默认状态
 */
export function resetAll(): ParamState {
  return createDefaultState();
}

/**
 * 深拷贝状态，用于撤销/重做。
 *
 * @param state 状态
 * @returns 深拷贝
 */
export function snapshot(state: ParamState): ParamState {
  return JSON.parse(JSON.stringify(state)) as ParamState;
}

/**
 * 统计四种来源的数量。
 *
 * @param state 状态
 * @returns 来源计数
 */
export function getProvenanceSummary(state: ParamState): Record<ParamSource, number> {
  const summary: Record<ParamSource, number> = { default: 0, derived: 0, model: 0, user: 0 };
  for (const entry of Object.values(state)) {
    summary[entry.source] += 1;
  }
  return summary;
}

/**
 * 把指定键标记为 derived。
 *
 * @param state 状态
 * @param keys 参数键列表
 * @param reason 理由
 * @returns 新状态
 * @throws AudioLensError 未知键
 */
export function markDerived(state: ParamState, keys: readonly string[], reason: string): ParamState {
  const next: ParamState = { ...state };
  for (const key of keys) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      throw new AudioLensError("PARAM_UNKNOWN_KEY", `未知参数键：${key}`);
    }
    const entry = state[key];
    if (!entry) {
      throw new AudioLensError("PARAM_UNKNOWN_KEY", `缺少参数：${key}`);
    }
    next[key] = { value: cloneValue(entry.value), source: "derived", reason };
  }
  return next;
}

/**
 * 应用模型提案：先校验、再整体写入，source 为 model；失败时不产生部分写入。
 *
 * @param state 旧状态
 * @param proposal 提案
 * @returns 新状态
 * @throws AudioLensError 未知键或非法值
 */
export function applyModelProposal(state: ParamState, proposal: Record<string, ModelProposalEntry>): ParamState {
  const next: ParamState = { ...state };
  for (const [key, entry] of Object.entries(proposal)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      throw new AudioLensError("PARAM_UNKNOWN_KEY", `未知参数键：${key}`);
    }
    const result = validateValue(definition, entry.value);
    if (!result.ok) {
      throw new AudioLensError("PARAM_INVALID", `${key}: ${result.message}`);
    }
    if (entry.reason !== null && typeof entry.reason !== "string") {
      throw new AudioLensError("PARAM_INVALID", `${key}: 理由必须为字符串或 null`);
    }
    next[key] = { value: cloneValue(entry.value), source: "model", reason: entry.reason };
  }
  const stateResult = validateState(next);
  if (!stateResult.ok) {
    throw new AudioLensError("PARAM_INVALID", stateResult.message);
  }
  return next;
}
