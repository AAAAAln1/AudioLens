import { markTransactionUndone } from "../core/agent/session";
import type { AgentSessionOps } from "./agent-session-ops";
import type { AgentDeps, UseAgentReturn } from "./agent-types";

export function createUndo(
  deps: AgentDeps,
  ops: AgentSessionOps,
  { session, error, lastEvaluation }: Pick<UseAgentReturn, "session" | "error" | "lastEvaluation">,
  resetContext: () => void,
) {
  return (transactionId: string): boolean => {
    const transaction = session.value.transactions.find(
      (entry) => entry.transactionId === transactionId && entry.undoAvailable,
    );
    if (!transaction) return false;
    try {
      deps.restoreParams(transaction.beforeParams);
      deps.invalidateResult?.("Agent 撤销事务：处理结果失效");
      session.value = markTransactionUndone(session.value, transactionId);
      lastEvaluation.value = null;
      resetContext();
      ops.audit(
        "rollback",
        `撤销事务 ${transactionId}：恢复 ${transaction.changeSet.length} 个参数并清空处理结果`,
        transactionId,
      );
      ops.pushMessage(
        "agent",
        `已撤销本次修改（${transaction.changeSet.length} 个参数）。原处理结果与参数已不一致，已标记失效，请重新处理后再导出。`,
      );
      return true;
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "撤销失败";
      error.value = "AGENT_ROLLBACK_FAILED";
      ops.audit("error", message, transactionId);
      ops.pushMessage("agent", `撤销失败：${message}`);
      return false;
    }
  };
}
