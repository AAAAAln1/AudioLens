/**
 * 对话状态机（Phase 14）：仅允许计划 22.2.1 定义的状态转移。
 */
import { AudioLensError } from "../errors";
import type { AgentStage, TransitionRecord } from "./types";

/** 允许的状态转移（文档 11.3）。 */
const ALLOWED: Record<AgentStage, readonly AgentStage[]> = {
  idle: ["understanding", "error"],
  understanding: ["planning", "idle", "error"],
  planning: ["proposing", "idle", "error"],
  proposing: ["executing", "awaiting_approval", "idle", "error"],
  executing: ["measuring", "error"],
  measuring: ["evaluating", "error"],
  evaluating: ["iterating", "done", "error"],
  iterating: ["planning", "executing", "error"],
  awaiting_approval: ["executing", "applying_destructive", "idle", "error"],
  applying_destructive: ["verifying_destructive", "error"],
  verifying_destructive: ["done", "error"],
  done: ["idle", "error"],
  error: ["idle"],
};

/** 状态机实例。 */
export interface AgentStateMachine {
  /** 当前阶段。 */
  readonly stage: AgentStage;
  /** 转移日志。 */
  readonly log: readonly TransitionRecord[];
  /**
   * 执行转移。
   *
   * @param to 目标阶段
   * @param reason 理由
   * @param turnIndex 轮次
   * @throws AudioLensError 非法转移
   */
  transition(to: AgentStage, reason: string, turnIndex: number): void;
}

/**
 * 创建状态机。
 *
 * @param initial 初始阶段
 * @returns 状态机
 */
export function createStateMachine(initial: AgentStage = "idle"): AgentStateMachine {
  let stage = initial;
  const log: TransitionRecord[] = [];
  return {
    get stage() {
      return stage;
    },
    get log() {
      return log;
    },
    transition(to: AgentStage, reason: string, turnIndex: number): void {
      const allowed = ALLOWED[stage] ?? [];
      if (!allowed.includes(to)) {
        throw new AudioLensError("AGENT_INVALID_TRANSITION", `非法状态转移：${stage} → ${to}`);
      }
      log.push({ from: stage, to, reason, turnIndex });
      stage = to;
    },
  };
}

/**
 * 判断转移是否允许。
 *
 * @param from 起点
 * @param to 终点
 * @returns 是否允许
 */
export function canTransition(from: AgentStage, to: AgentStage): boolean {
  return (ALLOWED[from] ?? []).includes(to);
}

/** 全部允许转移（测试与文档用）。 */
export const ALLOWED_TRANSITIONS: Readonly<Record<AgentStage, readonly AgentStage[]>> = ALLOWED;
