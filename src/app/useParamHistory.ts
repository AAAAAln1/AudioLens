/**
 * 参数撤销/重做用例：把有界历史栈与宿主参数写入连接起来。
 *
 * 撤销/重做后处理结果与参数不再一致，因此同时标记结果失效。
 */
import { computed, ref, type ComputedRef, type Ref } from "vue";
import { cloneParamState } from "./pipeline-params";
import { createParamHistory, type HistorySource } from "../core/params/history";
import type { ParamState } from "../core/params/types";

/** 撤销/重做宿主依赖。 */
export interface ParamHistoryDeps {
  /** 当前参数。 */
  getParams(): ParamState;
  /** 写入参数（需通过宿主校验）。 */
  setParams(params: ParamState): void;
  /** 使处理结果失效。 */
  invalidateResult(reason: string): void;
  /** 当前时间（测试）。 */
  now?: () => string;
  /** 历史上限。 */
  limit?: number;
}

/** useParamHistory 返回值。 */
export interface UseParamHistoryReturn {
  /** 是否可撤销。 */
  readonly canUndo: Ref<boolean>;
  /** 是否可重做。 */
  readonly canRedo: Ref<boolean>;
  /** 最近一条可撤销摘要。 */
  readonly lastSummary: ComputedRef<string | null>;
  /** 记录变更前快照；可传逻辑事务 ID。 */
  record(source: HistorySource, summary: string, before?: ParamState, id?: string): string | null;
  /** 查看栈顶可撤销项的逻辑事务 ID（不消费）。 */
  peekUndoId(): string | null;
  /** 查看栈顶可撤销项。 */
  peekUndo(): import("../core/params/history").ParamHistoryEntry | null;
  /** 撤销。 */
  undo(): boolean;
  /** 重做。 */
  redo(): boolean;
  /** 清空历史。 */
  clear(): void;
}

/**
 * 创建撤销/重做用例。
 *
 * @param deps 宿主依赖
 * @returns 状态与动作
 */
export function useParamHistory(deps: ParamHistoryDeps): UseParamHistoryReturn {
  const after: ParamState[] = [];
  const history = createParamHistory(deps.limit ?? 50);
  const canUndo = ref(false);
  const canRedo = ref(false);
  const lastSummary = ref<string | null>(null);

  /**
   * 同步可撤销状态。
   */
  function sync(): void {
    canUndo.value = history.canUndo();
    canRedo.value = history.canRedo();
    lastSummary.value = history.lastSummary();
  }

  /**
   * 记录变更前快照。
   *
   * @param source 来源
   * @param summary 摘要
   */
  function record(source: HistorySource, summary: string, before?: ParamState, id?: string): string | null {
    after.length = 0;
    const entryId = id ?? null;
    history.record(
      before ?? deps.getParams(),
      source,
      summary,
      deps.now ? deps.now() : new Date().toISOString(),
      entryId ?? undefined,
    );
    sync();
    return entryId;
  }

  const peekUndoId = (): string | null => history.peekUndo()?.id ?? null;
  const peekUndo = () => history.peekUndo();

  /**
   * 撤销。
   *
   * @returns 是否执行了撤销
   */
  function undo(): boolean {
    const current = cloneParamState(deps.getParams());
    const entry = history.undo();
    if (!entry) {
      return false;
    }
    try {
      deps.setParams(entry.params);
    } catch (e) {
      history.redo();
      throw e;
    }
    after.push(current);
    deps.invalidateResult(`撤销（${entry.summary}）：处理结果失效`);
    sync();
    return true;
  }

  /**
   * 重做。
   *
   * @returns 是否执行了重做
   */
  function redo(): boolean {
    const next = after[after.length - 1];
    if (!next) return false;
    const entry = history.redo();
    if (!entry) {
      return false;
    }
    try {
      deps.setParams(cloneParamState(next));
    } catch (e) {
      history.undo();
      throw e;
    }
    after.pop();
    deps.invalidateResult(`重做（${entry.summary}）：处理结果失效`);
    sync();
    return true;
  }

  /**
   * 清空历史。
   */
  function clear(): void {
    history.clear();
    after.length = 0;
    sync();
  }

  return {
    canUndo,
    canRedo,
    lastSummary: computed(() => lastSummary.value),
    record,
    peekUndoId,
    peekUndo,
    undo,
    redo,
    clear,
  };
}
