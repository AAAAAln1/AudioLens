/**
 * 默认状态生成与值克隆。
 */
import { PARAM_SCHEMA } from "./schema/index";
import type { ParamState } from "./types";

/**
 * 克隆参数值（数组深拷贝，其他值原样返回）。
 *
 * @param value 参数值
 * @returns 克隆值
 */
export function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.slice() as T;
  }
  return value;
}

/**
 * 按 Schema 生成全部参数的默认状态。
 *
 * @returns 默认状态
 */
export function createDefaultState(): ParamState {
  const state: ParamState = {};
  for (const definition of PARAM_SCHEMA) {
    state[definition.key] = {
      value: cloneValue(definition.default),
      source: "default",
      reason: null,
    };
  }
  return state;
}
