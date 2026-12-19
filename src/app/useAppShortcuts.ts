/**
 * 全局快捷键（文档 2.9 / 10.5）：输入框聚焦时不抢占，快捷键不触发破坏性操作。
 */

/** 快捷键帮助条目。 */
export interface ShortcutRow {
  /** 按键。 */
  readonly keys: string;
  /** 动作说明。 */
  readonly action: string;
}

/** 快捷键帮助条目列表。 */
export const SHORTCUT_ROWS: readonly ShortcutRow[] = [
  { keys: "Space", action: "播放 / 暂停（可视化区域聚焦时）" },
  { keys: "A", action: "监听原声（焦点不在输入框时）" },
  { keys: "B", action: "监听处理后（焦点不在输入框时）" },
  { keys: "Ctrl/Cmd + \\", action: "折叠 / 展开 Agent 栏" },
  { keys: "← / →", action: "播放头微移" },
  { keys: "Shift + ← / →", action: "扩展选区" },
  { keys: "Ctrl/Cmd + Z", action: "撤销参数修改" },
  { keys: "Ctrl/Cmd + Shift + Z", action: "重做" },
  { keys: "Ctrl/Cmd + O", action: "导入音频" },
  { keys: "Ctrl/Cmd + Enter", action: "应用参数并处理" },
  { keys: "Ctrl/Cmd + E", action: "导出 WAV" },
  { keys: "Escape", action: "取消处理 / 关闭弹层 / 清除选区" },
  { keys: "?", action: "打开或关闭本帮助" },
];

/** 快捷键动作。 */
export interface ShortcutActions {
  /** 撤销参数。 */
  undo(): void;
  /** 重做参数。 */
  redo(): void;
  /** 打开导入对话框。 */
  openImport(): void;
  /** 应用参数并处理（仅参数视图）。 */
  apply(): void;
  /** 导出 WAV。 */
  exportWav(): void;
  /** 取消处理。 */
  cancelProcessing(): void;
  /** 关闭最上层弹层；返回是否已关闭。 */
  closeLayer(): boolean;
  /** 切换快捷键帮助。 */
  toggleShortcuts(): void;
  /** 当前是否参数视图。 */
  isParameterView(): boolean;
  /** 是否存在处理结果。 */
  hasResult(): boolean;
  /** 无结果时的提示。 */
  reportMissingResult(): void;
  /** 是否正在处理。 */
  isProcessing(): boolean;
  /** 切换监听轨（可选；未接线时不响应 A / B）。 */
  selectTrack?(track: "A" | "B"): void;
  /** 折叠 / 展开 Agent 栏（可选；未接线时不响应 Ctrl/Cmd + \）。 */
  toggleAgent?(): void;
}

/**
 * 创建快捷键处理器。
 *
 * @param actions 动作
 * @returns 键盘事件处理器
 */
export function createShortcutHandler(actions: ShortcutActions): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || target?.closest?.("[aria-modal=true]"))
      return;
    const tag = (target?.tagName ?? "").toLowerCase();
    const editing = tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable === true;
    const modifier = event.ctrlKey || event.metaKey;
    const key = (event.key ?? "").toLowerCase();
    if (modifier && key === "z") {
      if (editing) {
        return;
      }
      event.preventDefault();
      if (event.shiftKey) {
        actions.redo();
      } else {
        actions.undo();
      }
      return;
    }
    if (editing) {
      return;
    }
    if (modifier && key === "o") {
      event.preventDefault();
      actions.openImport();
      return;
    }
    if (modifier && event.key === "Enter") {
      event.preventDefault();
      if (actions.isParameterView()) {
        actions.apply();
      }
      return;
    }
    if (modifier && key === "e") {
      event.preventDefault();
      if (actions.hasResult()) {
        actions.exportWav();
      } else {
        actions.reportMissingResult();
      }
      return;
    }
    if (event.key === "Escape") {
      if (actions.closeLayer()) {
        return;
      }
      if (actions.isProcessing()) {
        actions.cancelProcessing();
      }
      return;
    }
    if (modifier && event.key === "\\") {
      // 只有工具栏接线后才接管，避免吞掉其他组件的组合键。
      if (actions.toggleAgent) {
        event.preventDefault();
        actions.toggleAgent();
      }
      return;
    }
    if (!modifier && !event.altKey && !event.shiftKey && (key === "a" || key === "b")) {
      if (actions.selectTrack) {
        event.preventDefault();
        actions.selectTrack(key === "a" ? "A" : "B");
      }
      return;
    }
    if (event.key === "?") {
      event.preventDefault();
      actions.toggleShortcuts();
    }
  };
}
