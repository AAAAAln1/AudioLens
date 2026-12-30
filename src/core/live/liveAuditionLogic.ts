/**
 * Live 试听纯逻辑：差量计算、回执核对与还原补丁。
 */
import type { LiveAuditionFlight, LiveDeviceSnapshot, LiveKeptRecord, LiveReceiptLike } from "./liveAuditionTypes";

/**
 * 构造保留记录：仅含实际变化键，并携带原点值。
 *
 * @param candidateId 候选 ID
 * @param touchedKeys 并集键
 * @param liveValues 最终生效值
 * @param baseParams 基线值
 * @param originOption 显式原点
 * @param at 时间戳
 * @returns 保留记录或 null
 */
export function buildKeptRecord(
  candidateId: string,
  touchedKeys: readonly string[],
  liveValues: Readonly<Record<string, number>>,
  baseParams: Readonly<Record<string, number>>,
  originOption: Readonly<Record<string, number>> | undefined,
  at: number,
): LiveKeptRecord | null {
  const changedKeys = touchedKeys.filter((key) => liveValues[key] !== baseParams[key]);
  if (changedKeys.length === 0) return null;
  const before: Record<string, number> = {};
  const after: Record<string, number> = {};
  const origin: Record<string, number> = {};
  for (const key of changedKeys) {
    before[key] = baseParams[key]!;
    after[key] = liveValues[key]!;
    origin[key] = originOption?.[key] ?? baseParams[key]!;
  }
  return { candidateId, before, after, origin, keys: changedKeys, at };
}

/**
 * 从当前生效值到候选目标求差（只含不同键）。
 *
 * @param touchedKeys 并集键
 * @param target 候选目标值
 * @param liveValues 当前生效值
 * @returns 写入补丁
 */
export function auditionPatch(
  touchedKeys: readonly string[],
  target: Readonly<Record<string, number>>,
  liveValues: Readonly<Record<string, number>>,
): Record<string, number> {
  const patch: Record<string, number> = {};
  for (const key of touchedKeys) {
    const desired = target[key]!;
    if (desired !== liveValues[key]) patch[key] = desired;
  }
  return patch;
}

/**
 * 核对回执是否与在途写入、快照和实际生效值完全一致。
 *
 * @param flight 在途写入
 * @param receipt 最新回执
 * @param snapshot 当前快照
 * @returns 是否合法匹配
 */
export function receiptMatchesFlight(
  flight: LiveAuditionFlight,
  receipt: LiveReceiptLike | null | undefined,
  snapshot: LiveDeviceSnapshot,
): boolean {
  if (!receipt) return false;
  const keys = Object.keys(flight.sent);
  return (
    receipt.requestId === flight.requestId &&
    receipt.status === "applied" &&
    receipt.epoch === snapshot.epoch &&
    receipt.revision === flight.expectedRevision &&
    snapshot.revision === receipt.revision &&
    Object.keys(receipt.effectiveValues).length === keys.length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(receipt.effectiveValues, key) &&
        Number.isFinite(receipt.effectiveValues[key]) &&
        receipt.effectiveValues[key] === snapshot.params[key],
    )
  );
}

/**
 * 计算仅属于本次试听且未被外部改动的还原补丁。
 *
 * @param snapshot 当前快照
 * @param touchedKeys 并集键
 * @param ownedKeys 本次拥有键
 * @param liveValues 本次最后生效值
 * @param baseParams 基线值
 * @returns 补丁与冲突标记
 */
export function restorePatch(
  snapshot: LiveDeviceSnapshot,
  touchedKeys: readonly string[],
  ownedKeys: ReadonlySet<string>,
  liveValues: Readonly<Record<string, number>>,
  baseParams: Readonly<Record<string, number>>,
): { readonly patch: Record<string, number>; readonly conflict: boolean } {
  const patch: Record<string, number> = {};
  let conflict = false;
  for (const key of touchedKeys) {
    if (!ownedKeys.has(key)) continue;
    const actual = snapshot.params[key] ?? liveValues[key]!;
    if (actual !== liveValues[key]) {
      conflict = true;
      continue;
    }
    if (actual !== baseParams[key]) patch[key] = baseParams[key]!;
  }
  return { patch, conflict };
}
