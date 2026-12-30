/**
 * 候选参数合并：基于冻结基线/引用展开完整状态，逐键给出可修正的结构化错误。
 *
 * 错误形状与验收规范 2.2.2 一致；齿音等数值参数越界或步长不符时只返回
 * `INVALID_STEP` / `OUT_OF_RANGE`、键、允许区间、步长与当前值。
 */
import { isParamAvailable } from "../../params/consumers";
import { cloneValue } from "../../params/defaults";
import { PARAM_KEYS, PARAM_SCHEMA_MAP } from "../../params/schema/index";
import type { ParamState } from "../../params/types";
import { validateCrossConstraints, validateValue } from "../../params/validate";
import type { ProcessChain } from "../../process/chain-profile";

/** 返回参数生效所需的模块或滤波器开关。 */
export function linkedSwitch(key: string): string | null {
  const filter = /^filter\.(lowPass|monoBelow|deEss)/.exec(key);
  const toggle = filter ? `filter.${filter[1]}Enabled` : `${key.split(".")[0]}.enabled`;
  return toggle !== key && PARAM_SCHEMA_MAP[toggle] ? toggle : null;
}

/** 合并失败。 */
export interface MergeFailure {
  readonly ok: false;
  readonly code: string;
  readonly field: string;
  readonly allowed?: unknown;
  readonly retryable: boolean;
}

/** 提示和纠错均从实际处理链读取参数名，避免模型按相似模块猜测开关。 */
export function availableParamKeys(chain: ProcessChain): string[] {
  return PARAM_KEYS.filter((key) => isParamAvailable(key, chain));
}

export function unknownParam(key: string, chain: ProcessChain): MergeFailure {
  const moduleId = key.split(".")[0];
  const available = availableParamKeys(chain);
  const keys = available.filter((name) => PARAM_SCHEMA_MAP[name]?.module === moduleId);
  const allowed = keys.length
    ? { keys }
    : { moduleIds: [...new Set(available.map((name) => PARAM_SCHEMA_MAP[name]!.module))] };
  return { ok: false, code: "PARAM_UNKNOWN_KEY", field: key, allowed, retryable: true };
}

/** 合并结果。 */
export type MergeResult =
  | { readonly ok: true; readonly state: ParamState; readonly corrected: readonly string[] }
  | MergeFailure;

/**
 * 深拷贝参数状态。
 *
 * @param params 参数
 * @returns 新状态
 */
export function copyParams(params: ParamState): ParamState {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(params)) {
    next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  return next;
}

/**
 * 在冻结基线（或引用的有效状态）上合并补丁并校验。
 *
 * @param base 冻结基线
 * @param patch 补丁（键到原始值）
 * @param chain 处理链
 * @param refEffective 引用对应的有效状态（覆盖时基于该配方展开）
 * @returns 合并结果或结构化失败
 */
export function mergeEffectiveChecked(
  base: ParamState,
  patch: Readonly<Record<string, unknown>>,
  chain: ProcessChain,
  refEffective?: ParamState | null,
): MergeResult {
  const next = copyParams(refEffective ?? base);
  const corrected: string[] = [];
  for (const [key, rawValue] of Object.entries(patch)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition || !Object.hasOwn(PARAM_SCHEMA_MAP, key)) return unknownParam(key, chain);
    if (!isParamAvailable(key, chain)) {
      return { ok: false, code: "PARAM_UNAVAILABLE", field: key, retryable: true };
    }
    let value = rawValue;
    if (typeof value === "number" && Number.isFinite(value)) {
      if (key === "eq.maxCut" || key === "eq.maxBoost") {
        value = Array<number>(17).fill(value);
        corrected.push(key);
      } else if (definition.type === "enum" && definition.options?.includes(String(value))) {
        value = String(value);
        corrected.push(key);
      }
    }
    const validation = validateValue(definition, value);
    if (!validation.ok) {
      const current = next[key]?.value ?? base[key]?.value ?? null;
      if (definition.type === "number" && (validation.code === "STEP" || validation.code === "RANGE")) {
        const code = validation.code === "STEP" ? "INVALID_STEP" : "OUT_OF_RANGE";
        return {
          ok: false,
          code,
          field: key,
          allowed: {
            min: definition.min ?? null,
            max: definition.max ?? null,
            step: definition.step ?? null,
            current,
            ...(definition.unit ? { unit: definition.unit } : {}),
          },
          retryable: true,
        };
      }
      return {
        ok: false,
        code: "PARAM_INVALID",
        field: key,
        allowed: {
          type: definition.type,
          ...(definition.options ? { options: [...definition.options] } : {}),
          current,
        },
        retryable: true,
      };
    }
    next[key] = { value: cloneValue(value), source: "model", reason: "Agent 候选" };
  }
  const violations = validateCrossConstraints(next);
  if (violations.length > 0) {
    return {
      ok: false,
      code: "CROSS_CONSTRAINT",
      field: "params",
      allowed: { violations },
      retryable: true,
    };
  }
  return { ok: true, state: next, corrected };
}

/**
 * 仅提取被改动的键值（用于补丁展示）。
 *
 * @param base 基线
 * @param effective 有效状态
 * @returns 补丁（含原值）
 */
export function changedValues(base: ParamState, effective: ParamState): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(effective)) {
    if (JSON.stringify(entry.value) !== JSON.stringify(base[key]?.value)) {
      patch[key] = entry.value;
    }
  }
  return patch;
}
