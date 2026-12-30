/**
 * 用户明确锁与保护项：本地校验模型/技能/偏好候选，不把约束丢失在摘要裁剪里。
 */
import type { ParamState } from "../../params/types";
import { stableSerialize } from "./candidates";

/** 单个锁定规格。 */
export interface LockSpec {
  /** 必须等于该值（精确目标）；缺省表示保持基线值不变。 */
  readonly exact?: unknown;
  /** 仅锁定数组参数的指定频段（如 eq.target 低中频）。 */
  readonly bands?: readonly number[];
}

/** 锁定集合。 */
export interface LockSet {
  readonly keys: Readonly<Record<string, LockSpec>>;
  /** 禁止改动的语义方向（如 bass_weight）。 */
  readonly directions: readonly string[];
  /** 给用户/模型看的人话说明。 */
  readonly descriptions: readonly string[];
}

/** 空锁定集合。 */
export const NO_LOCKS: LockSet = Object.freeze({ keys: {}, directions: [], descriptions: [] });

/** 违规项。 */
export interface LockViolation {
  readonly key: string;
  readonly band?: number;
  readonly expected?: unknown;
}

/**
 * 检查有效状态是否违反锁定项。
 *
 * @param base 冻结基线
 * @param effective 候选有效状态
 * @param locks 锁定集合
 * @returns 违规列表（空为通过）
 */
export function lockViolations(base: ParamState, effective: ParamState, locks: LockSet): LockViolation[] {
  const violations: LockViolation[] = [];
  for (const [key, spec] of Object.entries(locks.keys)) {
    const before = base[key]?.value;
    const after = effective[key]?.value;
    if (spec.bands && spec.bands.length > 0 && Array.isArray(before) && Array.isArray(after)) {
      for (const band of spec.bands) {
        if (stableSerialize((before as unknown[])[band]) !== stableSerialize((after as unknown[])[band])) {
          violations.push({ key, band, expected: (before as unknown[])[band] });
        }
      }
      continue;
    }
    if (spec.exact !== undefined) {
      if (stableSerialize(after) !== stableSerialize(spec.exact)) {
        violations.push({ key, expected: spec.exact });
      }
      continue;
    }
    if (stableSerialize(before) !== stableSerialize(after)) {
      violations.push({ key, expected: before ?? null });
    }
  }
  return violations;
}

/**
 * 把锁定项转换为渲染候选的保护键列表。
 *
 * @param locks 锁定集合
 * @returns 参数键
 */
export function lockKeyList(locks: LockSet): string[] {
  return Object.keys(locks.keys);
}

/**
 * 只有“整键保持不变”的锁定项才作为渲染器的不可变保护；精确值/频段锁由宿主逐项校验。
 *
 * @param locks 锁定集合
 * @returns 不可变保护的参数键
 */
export function immutableLockKeys(locks: LockSet): string[] {
  return Object.entries(locks.keys)
    .filter(([, spec]) => spec.exact === undefined && (!spec.bands || spec.bands.length === 0))
    .map(([key]) => key);
}
