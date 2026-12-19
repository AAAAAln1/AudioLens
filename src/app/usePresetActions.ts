/**
 * Preset 动作用例：列出、保存、导出、加载、删除与导入，统一错误上报。
 */
import { ref, type Ref } from "vue";
import type { PresetMeta, UsePresetReturn } from "./usePreset";

/** Preset 动作依赖。 */
export interface PresetActionsInput {
  /** Preset 管理器。 */
  readonly preset: UsePresetReturn;
  readonly confirmOverwrite?: (name: string) => Promise<boolean>;
  readonly recordHistory?: (name: string) => void;
  /** 上报错误（由宿主转为 UI 错误）。 */
  readonly reportError: (error: unknown) => void;
  /** 清除错误。 */
  readonly clearError: () => void;
}

/** Preset 动作 API。 */
export interface PresetActionsApi {
  /** Preset 列表。 */
  readonly presets: Ref<readonly PresetMeta[]>;
  /** 刷新列表。 */
  refreshPresets(): void;
  /** 保存 Preset。 */
  savePreset(name: string, note: string): Promise<void>;
  /** 导出 Preset。 */
  exportPreset(name: string, note: string): void;
  /** 加载 Preset。 */
  loadPreset(name: string): void;
  /** 删除 Preset。 */
  removePreset(name: string): void;
  /** 导入 Preset 文件。 */
  importPreset(file: File): Promise<void>;
}

/**
 * 创建 Preset 动作用例。
 *
 * @param input 依赖
 * @returns 状态与动作
 */
export function usePresetActions(input: PresetActionsInput): PresetActionsApi {
  const presets = ref<readonly PresetMeta[]>([]);

  const refreshPresets = (): void => {
    try {
      presets.value = input.preset.list();
    } catch (error) {
      input.reportError(error);
    }
  };

  const savePreset = async (name: string, note: string): Promise<void> => {
    try {
      const duplicate = input.preset.list().some((item) => item.name === name.trim());
      if (duplicate && !(await input.confirmOverwrite?.(name.trim()))) return;
      input.preset.save(name, note);
      refreshPresets();
      input.clearError();
    } catch (error) {
      input.reportError(error);
    }
  };

  const exportPreset = (name: string, note: string): void => {
    try {
      input.preset.exportCurrent(name, note);
      input.clearError();
    } catch (error) {
      input.reportError(error);
    }
  };

  const loadPreset = (name: string): void => {
    try {
      input.recordHistory?.(name);
      input.preset.load(name);
      input.clearError();
    } catch (error) {
      input.reportError(error);
    }
  };

  const removePreset = (name: string): void => {
    try {
      input.preset.remove(name);
      refreshPresets();
      input.clearError();
    } catch (error) {
      input.reportError(error);
    }
  };

  const importPreset = async (file: File): Promise<void> => {
    try {
      await input.preset.importFile(file);
      refreshPresets();
      input.clearError();
    } catch (error) {
      input.reportError(error);
    }
  };

  return { presets, refreshPresets, savePreset, exportPreset, loadPreset, removePreset, importPreset };
}
