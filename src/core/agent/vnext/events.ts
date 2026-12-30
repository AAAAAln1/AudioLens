/**
 * vNext 运行事件：统一关联标识、单调序号与去重。
 *
 * 界面只订阅这里的事件，不直接渲染供应商数据；`run.end` 在每个运行中唯一。
 */

/** 运行状态：由活动运行、待定卡与在途写入推导。 */
export type RunState = "idle" | "running" | "waiting" | "settling";

/** 终态。 */
export type RunTerminal = "completed" | "waiting" | "failed" | "cancelled" | "expired";

/** 核心事件类型。 */
export type EventKind =
  | "run.start"
  | "phase"
  | "reply.delta"
  | "reply.reset"
  | "message.final"
  | "tool.start"
  | "tool.progress"
  | "tool.end"
  | "candidate.ready"
  | "awaiting.input"
  | "feedback"
  | "commit.requested"
  | "commit.receipt"
  | "run.end";

/** 事件附加标识。 */
export interface EventMeta {
  readonly messageId?: string;
  readonly stepId?: string;
  readonly candidateId?: string;
  readonly requestId?: string;
  readonly txnId?: string;
}

/** 事件。 */
export interface RunEvent extends EventMeta {
  /** 会话 ID。 */
  readonly sessionId: string;
  /** 任务 ID。 */
  readonly taskId: string;
  /** 比较轮 ID。 */
  readonly roundId: string;
  /** 调度运行序号（会话内递增）。 */
  readonly runId: number;
  /** 运行内改口代次。 */
  readonly generation: number;
  /** 归并器单调序号。 */
  readonly seq: number;
  /** 类型。 */
  readonly kind: EventKind;
  /** 时间戳（毫秒）。 */
  readonly at: number;
  /** 负载。 */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** 事件接收端。 */
export interface EventHub {
  /** 当前关联标识。 */
  readonly ids: { readonly sessionId: string; readonly taskId: string; readonly roundId: string };
  /**
   * 发送事件。
   *
   * @param kind 类型
   * @param runId 运行序号
   * @param generation 代次
   * @param payload 负载
   * @param meta 附加标识
   * @returns 已归并事件
   */
  emit(
    kind: EventKind,
    runId: number,
    generation: number,
    payload: Readonly<Record<string, unknown>>,
    meta?: EventMeta,
  ): RunEvent;
  /**
   * 订阅事件。
   *
   * @param listener 监听器
   * @returns 取消订阅
   */
  subscribe(listener: (event: RunEvent) => void): () => void;
  /** 已有事件。 */
  readonly history: readonly RunEvent[];
  /**
   * 更新关联标识（新任务或新一轮）。
   *
   * @param ids 新标识
   */
  bind(ids: Partial<{ taskId: string; roundId: string }>): void;
}

/**
 * 创建事件归并器。
 *
 * @param sessionId 会话 ID
 * @param clock 时钟
 * @returns 事件中心
 */
export function createEventHub(sessionId: string, clock: () => number = () => Date.now()): EventHub {
  const ids = { sessionId, taskId: "task-1", roundId: "round-1" };
  const history: RunEvent[] = [];
  const listeners = new Set<(event: RunEvent) => void>();
  let seq = 0;
  return {
    ids,
    emit(kind, runId, generation, payload, meta = {}) {
      seq += 1;
      const event: RunEvent = {
        ...ids,
        runId,
        generation,
        seq,
        kind,
        at: clock(),
        payload,
        ...meta,
      };
      history.push(event);
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // 单个监听器异常不影响其它订阅者与主流程。
        }
      }
      return event;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get history() {
      return history;
    },
    bind(next) {
      if (next.taskId) ids.taskId = next.taskId;
      if (next.roundId) ids.roundId = next.roundId;
    },
  };
}
