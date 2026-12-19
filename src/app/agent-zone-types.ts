/**
 * Agent 区对外句柄与补丁摘要类型。
 *
 * 应用壳与右侧 Agent 列共用，避免在两处重复声明同一结构。
 */

/** 参数补丁摘要行（补丁建议条与待确认卡共用）。 */
export interface AgentPatchRow {
  /** 参数键。 */
  readonly key: string;
  /** 参数名。 */
  readonly label: string;
  /** 旧值。 */
  readonly from: string;
  /** 新值。 */
  readonly to: string;
}

/** Agent 区对外句柄（由 AgentChat 通过 defineExpose 提供，AgentZoneColumn 透传）。 */
export interface AgentChatHandle {
  /** 待确认项数量（参数改动 + 未过期审批）。 */
  readonly pendingCount: number;
  /** 待确认参数改动。 */
  readonly pendingChanges: readonly AgentPatchRow[];
  /** 聚焦输入框。 */
  focusInput(): void;
  /** 填入文本并聚焦（不发送）。 */
  fillInput(text: string): void;
  /** 确认应用待确认改动。 */
  applyPending(): void;
  /** 拒绝待确认改动。 */
  rejectPending(): void;
  /** 滚动到待确认卡。 */
  scrollToPending(): void;
}
