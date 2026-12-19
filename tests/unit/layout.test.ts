import { describe, expect, it } from "vitest";
import {
  LAYOUT_LIMITS,
  LAYOUT_STORAGE_KEY,
  createDefaultLayout,
  loadLayout,
  normalizeLayout,
  resolveLayout,
  saveLayout,
  type LayoutStorage,
  type PanelLayout,
} from "../../src/app/layout";

/**
 * 内存存储。
 */
class MemoryStorage implements LayoutStorage {
  readonly data = new Map<string, string>();

  /**
   * 读取。
   *
   * @param key 键
   * @returns 值
   */
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  /**
   * 写入。
   *
   * @param key 键
   * @param value 值
   */
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

describe("布局状态", () => {
  it("默认布局符合约束", () => {
    const layout = createDefaultLayout();
    expect(layout.leftWidth).toBe(LAYOUT_LIMITS.left.default);
    expect(layout.rightWidth).toBe(LAYOUT_LIMITS.right.default);
    expect(layout.leftCollapsed).toBe(false);
    expect(layout.playerHeight).toBe(LAYOUT_LIMITS.player.default);
    expect(layout.displayHeight).toBe(LAYOUT_LIMITS.display.default);
  });

  it("显示坞高度：默认 280，缺失回落，越界被限制", () => {
    const storage = new MemoryStorage();
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ leftWidth: 260, rightWidth: 380 }));
    expect(loadLayout(storage).displayHeight).toBe(LAYOUT_LIMITS.display.default);
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ displayHeight: 9999 }));
    expect(loadLayout(storage).displayHeight).toBe(LAYOUT_LIMITS.display.max);
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ displayHeight: 10 }));
    expect(loadLayout(storage).displayHeight).toBe(LAYOUT_LIMITS.display.min);
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ displayHeight: "x" }));
    expect(loadLayout(storage).displayHeight).toBe(LAYOUT_LIMITS.display.default);
    const saved = saveLayout({ ...createDefaultLayout(), displayHeight: 360 }, storage);
    expect(saved.displayHeight).toBe(360);
    expect(loadLayout(storage).displayHeight).toBe(360);
  });

  it("保存后可恢复，损坏数据回退默认值", () => {
    const storage = new MemoryStorage();
    const layout: PanelLayout = {
      ...createDefaultLayout(),
      leftWidth: 300,
      rightWidth: 500,
      leftCollapsed: true,
    };
    saveLayout(layout, storage);
    expect(storage.getItem(LAYOUT_STORAGE_KEY)).toContain("300");
    const restored = loadLayout(storage);
    expect(restored.leftWidth).toBe(300);
    expect(restored.rightWidth).toBe(500);
    expect(restored.leftCollapsed).toBe(true);
    storage.setItem(LAYOUT_STORAGE_KEY, "{not-json");
    expect(loadLayout(storage).leftWidth).toBe(LAYOUT_LIMITS.left.default);
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ leftWidth: "x", rightWidth: -100 }));
    expect(loadLayout(storage).rightWidth).toBe(LAYOUT_LIMITS.right.min);
  });

  it("宽度与高度被限制在最小/最大值", () => {
    const layout = normalizeLayout({
      ...createDefaultLayout(),
      leftWidth: 10,
      rightWidth: 9999,
      agentInputHeight: 1,
      playerHeight: 999,
    });
    expect(layout.leftWidth).toBe(LAYOUT_LIMITS.left.min);
    expect(layout.rightWidth).toBe(LAYOUT_LIMITS.right.max);
    expect(layout.agentInputHeight).toBe(LAYOUT_LIMITS.agentInput.min);
    expect(layout.playerHeight).toBe(LAYOUT_LIMITS.player.max);
  });

  it("空间不足时先折叠左栏，再折叠右栏", () => {
    const layout: PanelLayout = {
      ...createDefaultLayout(),
      leftWidth: 420,
      rightWidth: 560,
    };
    const narrow = resolveLayout(layout, 1000);
    expect(narrow.wide).toBe(true);
    expect(narrow.leftCollapsed).toBe(true);
    const stacked = resolveLayout(layout, 800);
    expect(stacked.wide).toBe(false);
    expect(stacked.leftCollapsed).toBe(true);
    expect(stacked.rightCollapsed).toBe(true);
  });

  it("中央工作区至少 480px：超宽时优先折叠左栏", () => {
    const layout: PanelLayout = { ...createDefaultLayout(), leftWidth: 420, rightWidth: 560 };
    const resolved = resolveLayout(layout, 1100);
    expect(resolved.wide).toBe(true);
    expect(resolved.leftCollapsed).toBe(true);
    const center =
      1100 -
      (resolved.leftCollapsed ? 18 : resolved.leftWidth + 6) -
      (resolved.rightCollapsed ? 18 : resolved.rightWidth + 6);
    expect(center).toBeGreaterThanOrEqual(480);
  });
});
it("临界宽度使用窄栏并计入恢复槽", () => {
  for (const width of [900, 1024, 1131, 1132, 1279]) {
    const r = resolveLayout(createDefaultLayout(), width);
    expect(r.rightWidth).toBe(320);
    expect(r.leftWidth).toBe(240);
    expect(width - (r.leftCollapsed ? 18 : r.leftWidth + 6) - 326).toBeGreaterThanOrEqual(480);
  }
});
