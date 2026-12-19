/**
 * 应用壳用例：弹层开关与全局快捷键。
 *
 * 从 App.vue 抽出，保证单文件不超过 500 行。
 */
import { ref, type Ref } from "vue";
import { SHORTCUT_ROWS, createShortcutHandler, type ShortcutActions } from "./useAppShortcuts";

/** 应用壳依赖。 */
export interface AppShellDeps {
  /** 撤销参数修改。 */
  undo(): void;
  /** 重做参数修改。 */
  redo(): void;
  /** 应用参数并处理。 */
  apply(): void;
  /** 导出 WAV。 */
  exportWav(): void;
  /** 取消处理。 */
  cancelProcessing(): void;
  /** 打开导入文件选择。 */
  openImport(): void;
  /** 当前是否参数视图。 */
  isParameterView(): boolean;
  /** 是否有处理结果。 */
  hasResult(): boolean;
  /** 是否处理中。 */
  isProcessing(): boolean;
  /** 报告缺少处理结果。 */
  reportMissingResult(): void;
  /** 切换监听轨（可选；未接线时 A / B 快捷键不生效）。 */
  selectTrack?(track: "A" | "B"): void;
  /** 折叠 / 展开 Agent 栏（可选）。 */
  toggleAgent?(): void;
}

/** 应用壳返回值。 */
export interface AppShellApi {
  /** 设置对话框是否打开。 */
  readonly settingsOpen: Ref<boolean>;
  /** 快捷键对话框是否打开。 */
  readonly shortcutsOpen: Ref<boolean>;
  /** 快捷键说明行。 */
  readonly shortcutRows: typeof SHORTCUT_ROWS;
  /** 全局键盘处理。 */
  readonly onGlobalKeyDown: (event: KeyboardEvent) => void;
}

/**
 * 创建应用壳用例。
 *
 * @param deps 依赖
 * @returns 弹层状态与动作
 */
export function useAppShell(deps: AppShellDeps): AppShellApi {
  const settingsOpen = ref(false);
  const shortcutsOpen = ref(false);

  /** 可选动作只在调用方接线后才加入，避免出现死快捷键。 */
  const optionalActions: Pick<ShortcutActions, "selectTrack" | "toggleAgent"> = {
    ...(deps.selectTrack ? { selectTrack: deps.selectTrack } : {}),
    ...(deps.toggleAgent ? { toggleAgent: deps.toggleAgent } : {}),
  };

  const onGlobalKeyDown = createShortcutHandler({
    undo: deps.undo,
    redo: deps.redo,
    openImport: deps.openImport,
    apply: deps.apply,
    exportWav: deps.exportWav,
    cancelProcessing: deps.cancelProcessing,
    closeLayer: () => {
      if (shortcutsOpen.value) {
        shortcutsOpen.value = false;
        return true;
      }
      if (settingsOpen.value) {
        settingsOpen.value = false;
        return true;
      }
      return false;
    },
    toggleShortcuts: () => {
      shortcutsOpen.value = !shortcutsOpen.value;
    },
    isParameterView: deps.isParameterView,
    hasResult: deps.hasResult,
    reportMissingResult: deps.reportMissingResult,
    isProcessing: deps.isProcessing,
    ...optionalActions,
  });

  return { settingsOpen, shortcutsOpen, shortcutRows: SHORTCUT_ROWS, onGlobalKeyDown };
}
