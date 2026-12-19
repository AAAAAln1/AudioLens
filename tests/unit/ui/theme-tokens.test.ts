// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { THEME_STORAGE_KEY, useTheme } from "../../../src/app/useTheme";

const tokensCss = readFileSync(resolve("src/ui/styles/tokens.css"), "utf8");

/**
 * 读取单个文件内容。
 *
 * @param relative 相对仓库根的路径
 * @returns 内容
 */
function read(relative: string): string {
  return readFileSync(resolve(relative), "utf8");
}

/**
 * 递归读取目录下全部 CSS 内容。
 *
 * @param relative 相对仓库根的目录
 * @returns 合并内容
 */
function readAll(relative: string): string {
  const root = resolve(relative);
  const parts: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      parts.push(readAll(join(relative, entry.name)));
      continue;
    }
    if (entry.name.endsWith(".css")) {
      parts.push(read(join(relative, entry.name)));
    }
  }
  return parts.join("\n");
}

/**
 * 取出指定选择器块的内容。
 *
 * @param selector 选择器
 * @returns 块内容
 */
function blockOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(tokensCss);
  if (!match || match[1] === undefined) {
    throw new Error(`未找到样式块：${selector}`);
  }
  return match[1];
}

/**
 * 读取块内令牌值。
 *
 * @param block 块内容
 * @param name 令牌名（不含 --）
 * @returns 值
 */
function tokenOf(block: string, name: string): string {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  if (!match || match[1] === undefined) {
    throw new Error(`未找到令牌：--${name}`);
  }
  return match[1].trim();
}

/**
 * 十六进制转相对亮度。
 *
 * @param hex 十六进制颜色
 * @returns 相对亮度
 */
function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((offset) => {
    const part = Number.parseInt(value.slice(offset, offset + 2), 16) / 255;
    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = channels;
  if (r === undefined || g === undefined || b === undefined) {
    throw new Error(`非法颜色：${hex}`);
  }
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * 计算对比度。
 *
 * @param foreground 前景色
 * @param background 背景色
 * @returns 对比度
 */
function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

const dark = blockOf(":root");
const light = blockOf(':root[data-theme="light"]');

const DARK_EXPECTED: Readonly<Record<string, string>> = {
  "color-canvas": "#090a1d",
  "color-panel": "#11142d",
  "color-raised": "#1a1e40",
  "color-inset": "#07091a",
  "color-hover": "#262c52",
  "color-active": "#333968",
  "color-selected": "#292e52",
  "color-border-subtle": "#252b4a",
  "color-border": "#373d60",
  "color-border-strong": "#7e86b2",
  "color-border-focus": "#c0ff49",
  "color-text": "#f6f6ff",
  "color-text-secondary": "#bdc5ed",
  "color-text-muted": "#a8b0d2",
  "color-text-disabled": "#9ca3c6",
  "color-on-accent": "#111820",
  "color-accent": "#c0ff49",
  "color-accent-soft": "#26353b",
  "color-signal-original": "#67e5ff",
  "color-signal-processed": "#ff8ece",
  "color-signal-diff": "#bba7ff",
  "color-led-on": "#87dbac",
  "color-led-off": "#565e89",
  "color-status-ok": "#87dbac",
  "color-status-warn": "#f6d483",
  "color-status-error": "#ffa8a4",
  "color-meter-low": "#87dbac",
  "color-meter-mid": "#f6d483",
  "color-meter-high": "#ffa8a4",
  "color-source-default": "#a6b9ba",
  "color-source-derived": "#b1dde4",
  "color-source-model": "#dcc0f9",
  "color-source-user": "#b1dde4",
  "space-0": "2px",
  "space-1-5": "6px",
  "radius-xs": "2px",
  "radius-sm": "2px",
  "radius-md": "3px",
  "radius-lg": "4px",
  "text-micro": "12px/18px",
  "text-label": "13px/20px",
  "text-body": "14px/22px",
  "text-readout": "14px/20px",
  "text-title": "16px/24px",
  "text-timecode": "22px/28px",
  "menubar-h": "28px",
  "transport-h": "48px",
  "knob-lg": "56px",
};

const LIGHT_REQUIRED: readonly string[] = [
  "color-canvas",
  "color-panel",
  "color-raised",
  "color-inset",
  "color-hover",
  "color-active",
  "color-selected",
  "color-border-subtle",
  "color-border",
  "color-border-strong",
  "color-border-focus",
  "color-text",
  "color-text-secondary",
  "color-text-muted",
  "color-text-disabled",
  "color-on-accent",
  "color-accent",
  "color-accent-soft",
  "color-signal-original",
  "color-signal-processed",
  "color-signal-diff",
  "color-led-on",
  "color-led-off",
  "color-status-ok",
  "color-status-warn",
  "color-status-error",
  "color-status-info",
  "color-meter-low",
  "color-meter-mid",
  "color-meter-high",
  "color-meter-off",
  "color-source-default",
  "color-source-derived",
  "color-source-model",
  "color-source-user",
];

describe("主题状态", () => {
  beforeEach(() => {
    delete document.documentElement.dataset.theme;
    localStorage.clear();
  });

  it("默认主题为暗色", () => {
    const { theme } = useTheme();
    expect(theme.value).toBe("dark");
  });

  it("应用主题同步根元素与持久化", () => {
    const { theme, applyTheme } = useTheme();
    applyTheme("light");
    expect(theme.value).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("切换在明暗之间往返", () => {
    const { theme, toggleTheme } = useTheme();
    toggleTheme();
    expect(theme.value).toBe("light");
    toggleTheme();
    expect(theme.value).toBe("dark");
  });

  it("根元素与持久化优先于默认值", () => {
    document.documentElement.dataset.theme = "light";
    expect(useTheme().theme.value).toBe("light");
    delete document.documentElement.dataset.theme;
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    expect(useTheme().theme.value).toBe("light");
    localStorage.setItem(THEME_STORAGE_KEY, "neon");
    expect(useTheme().theme.value).toBe("dark");
  });
});

describe("暗色令牌", () => {
  it("关键令牌值与设计规范一致", () => {
    for (const [name, expected] of Object.entries(DARK_EXPECTED)) {
      expect(tokenOf(dark, name), `--${name}`).toBe(expected);
    }
  });

  it("正文对比度 ≥ 4.5:1", () => {
    const panel = tokenOf(dark, "color-panel");
    const raised = tokenOf(dark, "color-raised");
    const inset = tokenOf(dark, "color-inset");
    expect(contrast(tokenOf(dark, "color-text"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-text-secondary"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-text-muted"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-text-muted"), raised)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-text-muted"), inset)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-on-accent"), tokenOf(dark, "color-accent"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-accent"), panel)).toBeGreaterThanOrEqual(4.5);
  });

  it("状态与信号色对比度达标", () => {
    const panel = tokenOf(dark, "color-panel");
    const inset = tokenOf(dark, "color-inset");
    expect(contrast(tokenOf(dark, "color-status-ok"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-status-warn"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-status-error"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(dark, "color-signal-original"), inset)).toBeGreaterThanOrEqual(3);
    expect(contrast(tokenOf(dark, "color-signal-processed"), inset)).toBeGreaterThanOrEqual(3);
  });

  it("可交互控件边界 ≥ 3:1", () => {
    const strong = tokenOf(dark, "color-border-strong");
    expect(contrast(strong, tokenOf(dark, "color-panel"))).toBeGreaterThanOrEqual(3);
    expect(contrast(strong, tokenOf(dark, "color-raised"))).toBeGreaterThanOrEqual(3);
    expect(contrast(strong, tokenOf(dark, "color-inset"))).toBeGreaterThanOrEqual(3);
  });

  it("迁移期旧令牌别名已全部清除", () => {
    // P9：别名块删除后，全仓库不得再引用旧别名，也不得再定义。
    const legacy = [
      "color-bg",
      "color-surface",
      "color-surface-muted",
      "color-muted",
      "color-accent-contrast",
      "color-accent-surface",
      "color-success",
      "color-warning",
      "color-danger",
      "color-success-surface",
      "color-warning-surface",
      "color-danger-surface",
      "shadow-card",
      "max-width",
      "panel-width",
    ];
    const css = read("src/ui/styles/tokens.css");
    for (const name of legacy) {
      expect(css, `--${name}`).not.toContain(`--${name}:`);
    }
    const styles = readAll("src/ui/styles");
    for (const name of legacy) {
      expect(styles, `--${name}`).not.toContain(`var(--${name})`);
    }
  });
});

describe("浅色兼容主题", () => {
  it("全部语义令牌都有浅色取值", () => {
    for (const name of LIGHT_REQUIRED) {
      expect(tokenOf(light, name), `--${name}`).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("暗浅双色印刷均使用规定的信号色", () => {
    expect(tokenOf(light, "color-canvas")).toBe("#f6f6f0");
    expect(tokenOf(light, "color-signal-original")).toBe("#135e94");
    expect(tokenOf(light, "color-signal-processed")).toBe("#994308");
    for (const b of [light, dark])
      for (const bg of ["color-panel", "color-canvas", "color-raised", "color-inset"])
        expect(contrast(tokenOf(b, "color-border-strong"), tokenOf(b, bg))).toBeGreaterThanOrEqual(3);
  });
  it("浅色正文与强调色对比度达标", () => {
    const panel = tokenOf(light, "color-panel");
    expect(contrast(tokenOf(light, "color-text"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(light, "color-text-secondary"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(light, "color-text-muted"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(light, "color-accent"), panel)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokenOf(light, "color-on-accent"), tokenOf(light, "color-accent"))).toBeGreaterThanOrEqual(4.5);
  });
});
