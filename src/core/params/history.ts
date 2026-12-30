/**
 * 参数历史栈（文档 10.5）：有界撤销/重做，只保存参数快照与元数据。
 *
 * 不保存音频；每个历史项包含参数快照、来源、时间与变更摘要。
 */
import { cloneValue } from "./defaults";
import type { ParamState } from "./types";

/** 历史来源。 */
export type HistorySource = "user" | "agent" | "preset" | "reset";

/** 单条历史项。 */
export interface ParamHistoryEntry {
  /** 逻辑事务 ID（助手卡与全局历史共享）。 */
  readonly id: string | null;
  /** 参数快照（变更前的值）。 */
  readonly params: ParamState;
  /** 来源。 */
  readonly source: HistorySource;
  /** ISO 时间。 */
  readonly timestamp: string;
  /** 变更摘要。 */
  readonly summary: string;
}

/** 历史栈。 */
export interface ParamHistory {
  /**
   * 记录一次变更前的参数快照。
   *
   * @param params 变更前参数
   * @param source 来源
   * @param summary 摘要
   * @param timestamp ISO 时间
   * @param id 逻辑事务 ID（可选）
   */
  record(params: ParamState, source: HistorySource, summary: string, timestamp?: string, id?: string): void;
  /** 查看栈顶可撤销项（不消费）。 */
  peekUndo(): ParamHistoryEntry | null;
  /**
   * 撤销：返回上一个快照并从撤销栈移到重做栈。
   *
   * @returns 快照或 null
   */
  undo(): ParamHistoryEntry | null;
  /**
   * 重做：返回被撤销的快照。
   *
   * @returns 快照或 null
   */
  redo(): ParamHistoryEntry | null;
  /** 是否可以撤销。 */
  canUndo(): boolean;
  /** 是否可以重做。 */
  canRedo(): boolean;
  /** 撤销栈大小。 */
  size(): number;
  /** 最近一条可撤销摘要。 */
  lastSummary(): string | null;
  /** 清空全部历史。 */
  clear(): void;
}

/** 默认历史上限。 */
export const HISTORY_LIMIT = 50;

/**
 * 深拷贝参数状态。
 *
 * @param params 参数
 * @returns 副本
 */
function copyState(params: ParamState): ParamState {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(params)) {
    next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  return next;
}

/**
 * 创建有界参数历史栈。
 *
 * 规则：新记录清空重做栈；超过上限时丢弃最旧。
 *
 * @param limit 上限（默认 50）
 * @returns 历史栈
 */
export function createParamHistory(limit = HISTORY_LIMIT): ParamHistory {
  const undoStack: ParamHistoryEntry[] = [];
  const redoStack: ParamHistoryEntry[] = [];
  return {
    record(
      params: ParamState,
      source: HistorySource,
      summary: string,
      timestamp = new Date().toISOString(),
      id?: string,
    ): void {
      undoStack.push({ id: id ?? null, params: copyState(params), source, timestamp, summary });
      if (undoStack.length > limit) {
        undoStack.splice(0, undoStack.length - limit);
      }
      redoStack.length = 0;
    },
    peekUndo(): ParamHistoryEntry | null {
      return undoStack[undoStack.length - 1] ?? null;
    },
    undo(): ParamHistoryEntry | null {
      const entry = undoStack.pop();
      if (!entry) {
        return null;
      }
      redoStack.push(entry);
      return entry;
    },
    redo(): ParamHistoryEntry | null {
      const entry = redoStack.pop();
      if (!entry) {
        return null;
      }
      undoStack.push(entry);
      return entry;
    },
    canUndo(): boolean {
      return undoStack.length > 0;
    },
    canRedo(): boolean {
      return redoStack.length > 0;
    },
    size(): number {
      return undoStack.length;
    },
    lastSummary(): string | null {
      return undoStack[undoStack.length - 1]?.summary ?? null;
    },
    clear(): void {
      undoStack.length = 0;
      redoStack.length = 0;
    },
  };
}
