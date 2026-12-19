/**
 * 界面偏好：简单 / 专业模式、引导状态与提示开关，持久化到 localStorage。
 *
 * 读取失败或字段非法时回落默认值；写入失败静默忽略。
 */
import { ref, type Ref } from "vue";

/** 界面模式。 */
export type UiMode = "simple" | "pro";

/** 持久化键。 */
export const UI_PREFS_STORAGE_KEY = "audiolens.ui.v1";

/** 单条字符串的最大长度。 */
const MAX_ID_LENGTH = 64;

/** 列表最多保留条数。 */
const MAX_IDS = 200;

/** 持久化结构。 */
export interface UiPrefsV1 {
  /** 结构版本。 */
  readonly version: 1;
  /** 界面模式。 */
  readonly mode: UiMode;
  /** 新手引导是否已完成或跳过。 */
  readonly tourDone: boolean;
  /** 已关闭的步骤提示。 */
  readonly dismissedHints: readonly string[];
  /** 已关闭自动提示的模块讲解。 */
  readonly dismissedExplainers: readonly string[];
}

/** useUiPrefs 返回值。 */
export interface UseUiPrefsReturn {
  /** 界面模式。 */
  readonly mode: Ref<UiMode>;
  /** 新手引导是否已完成。 */
  readonly tourDone: Ref<boolean>;
  /** 已关闭的步骤提示。 */
  readonly dismissedHints: Ref<string[]>;
  /** 已关闭自动提示的模块讲解。 */
  readonly dismissedExplainers: Ref<string[]>;
  /** 切换界面模式并持久化。 */
  setMode(value: UiMode): void;
  /** 标记新手引导完成。 */
  markTourDone(): void;
  /** 重新开始新手引导。 */
  restartTour(): void;
  /** 关闭某条步骤提示。 */
  dismissHint(id: string): void;
  /** 重新显示全部步骤提示。 */
  resetHints(): void;
  /** 关闭某模块的自动讲解提示。 */
  dismissExplainer(module: string): void;
}

/**
 * 规范化字符串列表。
 *
 * @param value 候选值
 * @returns 去重、截断后的列表
 */
function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids = value.filter((item): item is string => typeof item === "string" && item.length <= MAX_ID_LENGTH);
  return [...new Set(ids)].slice(0, MAX_IDS);
}

/**
 * 读取持久化偏好。
 *
 * @returns 偏好
 */
function readStored(): UiPrefsV1 {
  const defaults: UiPrefsV1 = {
    version: 1,
    mode: "simple",
    tourDone: false,
    dismissedHints: [],
    dismissedExplainers: [],
  };
  if (typeof localStorage === "undefined") {
    return defaults;
  }
  try {
    const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return defaults;
    }
    const record = parsed as Record<string, unknown>;
    return {
      version: 1,
      mode: record["mode"] === "pro" ? "pro" : "simple",
      tourDone: record["tourDone"] === true,
      dismissedHints: normalizeIds(record["dismissedHints"]),
      dismissedExplainers: normalizeIds(record["dismissedExplainers"]),
    };
  } catch {
    return defaults;
  }
}

/**
 * 创建界面偏好状态。
 *
 * @returns 偏好状态与动作
 */
export function useUiPrefs(): UseUiPrefsReturn {
  const stored = readStored();
  const mode = ref<UiMode>(stored.mode);
  const tourDone = ref<boolean>(stored.tourDone);
  const dismissedHints = ref<string[]>([...stored.dismissedHints]);
  const dismissedExplainers = ref<string[]>([...stored.dismissedExplainers]);

  /**
   * 持久化当前偏好；失败时静默忽略。
   */
  function persist(): void {
    if (typeof localStorage === "undefined") {
      return;
    }
    const next: UiPrefsV1 = {
      version: 1,
      mode: mode.value,
      tourDone: tourDone.value,
      dismissedHints: dismissedHints.value,
      dismissedExplainers: dismissedExplainers.value,
    };
    try {
      localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* 隐私模式或配额不足时静默忽略 */
    }
  }

  function setMode(value: UiMode): void {
    if (mode.value !== value) {
      mode.value = value;
      persist();
    }
  }

  function markTourDone(): void {
    if (!tourDone.value) {
      tourDone.value = true;
      persist();
    }
  }

  function restartTour(): void {
    tourDone.value = false;
    persist();
  }

  function dismissHint(id: string): void {
    if (!dismissedHints.value.includes(id)) {
      dismissedHints.value = [...dismissedHints.value, id].slice(-MAX_IDS);
      persist();
    }
  }

  function resetHints(): void {
    if (dismissedHints.value.length > 0) {
      dismissedHints.value = [];
      persist();
    }
  }

  function dismissExplainer(module: string): void {
    if (!dismissedExplainers.value.includes(module)) {
      dismissedExplainers.value = [...dismissedExplainers.value, module].slice(-MAX_IDS);
      persist();
    }
  }

  return {
    mode,
    tourDone,
    dismissedHints,
    dismissedExplainers,
    setMode,
    markTourDone,
    restartTour,
    dismissHint,
    resetHints,
    dismissExplainer,
  };
}
