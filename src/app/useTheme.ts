/**
 * 主题状态：暗色为默认，持久化到 localStorage。
 *
 * 初始化顺序：根元素 data-theme → 持久化键 → 默认 dark。
 */
import { ref, type Ref } from "vue";

/** 主题名。 */
export type ThemeName = "dark" | "light";

/** 持久化键。 */
export const THEME_STORAGE_KEY = "audiolens.theme.v1";

/** useTheme 返回值。 */
export interface UseThemeReturn {
  /** 当前主题。 */
  readonly theme: Ref<ThemeName>;
  /** 应用主题（同步根元素与持久化）。 */
  applyTheme(value: ThemeName): void;
  /** 在明暗之间切换。 */
  toggleTheme(): void;
}

/**
 * 判断字符串是否为合法主题名。
 *
 * @param value 候选值
 * @returns 是否合法
 */
function isThemeName(value: string | null | undefined): value is ThemeName {
  return value === "dark" || value === "light";
}

/**
 * 读取根元素上的主题。
 *
 * @returns 主题或 null
 */
function readDataset(): ThemeName | null {
  if (typeof document === "undefined") {
    return null;
  }
  const value = document.documentElement.dataset.theme;
  return isThemeName(value) ? value : null;
}

/**
 * 读取持久化主题。
 *
 * @returns 主题或 null
 */
function readStored(): ThemeName | null {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeName(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 写入持久化主题；失败时静默忽略。
 *
 * @param value 主题
 */
function writeStored(value: ThemeName): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, value);
  } catch {
    /* 隐私模式或配额不足时静默忽略 */
  }
}

/**
 * 解析初始主题。
 *
 * @returns 主题
 */
function resolveInitialTheme(): ThemeName {
  return readStored() ?? readDataset() ?? "dark";
}

/**
 * 创建主题状态。
 *
 * @returns 主题状态与动作
 */
export function useTheme(): UseThemeReturn {
  const theme = ref<ThemeName>(resolveInitialTheme());

  function applyTheme(value: ThemeName): void {
    theme.value = value;
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = value;
    }
    writeStored(value);
  }

  function toggleTheme(): void {
    applyTheme(theme.value === "dark" ? "light" : "dark");
  }

  return { theme, applyTheme, toggleTheme };
}
