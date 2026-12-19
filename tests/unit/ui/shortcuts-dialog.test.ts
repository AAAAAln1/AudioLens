// @vitest-environment jsdom
/**
 * 快捷键弹层与全局快捷键：焦点移入、Tab 循环、关闭归还焦点、新增 A / B 与 Ctrl/Cmd + \。
 */
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import ShortcutsDialog from "../../../src/ui/layout/ShortcutsDialog.vue";
import { SHORTCUT_ROWS, createShortcutHandler, type ShortcutActions } from "../../../src/app/useAppShortcuts";

/**
 * 构造快捷键动作桩。
 *
 * @param overrides 覆盖项
 * @returns 动作
 */
function shortcutActions(overrides: Partial<ShortcutActions> = {}): ShortcutActions {
  return {
    undo: vi.fn(),
    redo: vi.fn(),
    openImport: vi.fn(),
    apply: vi.fn(),
    exportWav: vi.fn(),
    cancelProcessing: vi.fn(),
    closeLayer: vi.fn(() => false),
    toggleShortcuts: vi.fn(),
    isParameterView: vi.fn(() => true),
    hasResult: vi.fn(() => true),
    reportMissingResult: vi.fn(),
    isProcessing: vi.fn(() => false),
    ...overrides,
  };
}

/**
 * 构造键盘事件。
 *
 * @param init 事件初始化
 * @param target 事件目标
 * @returns 键盘事件
 */
function keyEvent(init: KeyboardEventInit, target?: HTMLElement): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
  if (target) {
    Object.defineProperty(event, "target", { value: target, configurable: true });
  }
  return event;
}

describe("ShortcutsDialog", () => {
  it("打开时聚焦关闭按钮，关闭后归还焦点", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "触发";
    document.body.appendChild(trigger);
    trigger.focus();
    const wrapper = mount(ShortcutsDialog, {
      props: { open: false, rows: SHORTCUT_ROWS },
      attachTo: document.body,
    });
    await wrapper.setProps({ open: true });
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(wrapper.get("button").element);
    await wrapper.setProps({ open: false });
    expect(document.activeElement).toBe(trigger);
    wrapper.unmount();
    trigger.remove();
  });

  it("Tab 在对话框内循环且 Escape 关闭", async () => {
    const wrapper = mount(ShortcutsDialog, {
      props: { open: true, rows: SHORTCUT_ROWS },
      attachTo: document.body,
    });
    await wrapper.vm.$nextTick();
    const dialog = wrapper.get('[role="dialog"]');
    const close = wrapper.get("button");
    (close.element as HTMLElement).focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    const prevent = vi.spyOn(event, "preventDefault");
    dialog.element.dispatchEvent(event);
    expect(prevent).toHaveBeenCalled();
    expect(document.activeElement).toBe(close.element);
    await dialog.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });

  it("渲染全部快捷键行", async () => {
    const wrapper = mount(ShortcutsDialog, { props: { open: true, rows: SHORTCUT_ROWS } });
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll("kbd")).toHaveLength(SHORTCUT_ROWS.length);
    expect(wrapper.get('[data-testid="shortcuts-dialog"]').attributes("aria-modal")).toBe("true");
    wrapper.unmount();
  });

  it("快捷键表包含 Space、A、B 与 Ctrl/Cmd + \\", async () => {
    const wrapper = mount(ShortcutsDialog, { props: { open: true, rows: SHORTCUT_ROWS } });
    await wrapper.vm.$nextTick();
    const keys = SHORTCUT_ROWS.map((row) => row.keys);
    expect(keys).toContain("Space");
    expect(keys).toContain("A");
    expect(keys).toContain("B");
    expect(keys).toContain("Ctrl/Cmd + \\");
    const text = wrapper.text();
    expect(text).toContain("监听原声");
    expect(text).toContain("监听处理后");
    expect(text).toContain("折叠 / 展开 Agent 栏");
    wrapper.unmount();
  });
});

describe("全局快捷键新增项", () => {
  it("A / B 切换监听轨，输入框聚焦与修饰键时让位", () => {
    const selectTrack = vi.fn();
    const handler = createShortcutHandler(shortcutActions({ selectTrack }));
    handler(keyEvent({ key: "a" }));
    handler(keyEvent({ key: "B" }));
    expect(selectTrack.mock.calls).toEqual([["A"], ["B"]]);

    selectTrack.mockClear();
    handler(keyEvent({ key: "a" }, document.createElement("textarea")));
    handler(keyEvent({ key: "b" }, document.createElement("input")));
    handler(keyEvent({ key: "a" }, document.createElement("select")));
    expect(selectTrack).not.toHaveBeenCalled();

    handler(keyEvent({ key: "a", ctrlKey: true }));
    handler(keyEvent({ key: "b", metaKey: true }));
    handler(keyEvent({ key: "a", altKey: true }));
    handler(keyEvent({ key: "B", shiftKey: true }));
    expect(selectTrack).not.toHaveBeenCalled();
  });

  it("未接线 selectTrack 时裸 A / B 不拦截按键", () => {
    const handler = createShortcutHandler(shortcutActions());
    const event = keyEvent({ key: "b" });
    const prevent = vi.spyOn(event, "preventDefault");
    handler(event);
    expect(prevent).not.toHaveBeenCalled();
  });

  it("Ctrl/Cmd + \\ 折叠或展开 Agent 栏", () => {
    const toggleAgent = vi.fn();
    const handler = createShortcutHandler(shortcutActions({ toggleAgent }));
    const ctrlEvent = keyEvent({ key: "\\", ctrlKey: true });
    const ctrlPrevent = vi.spyOn(ctrlEvent, "preventDefault");
    handler(ctrlEvent);
    expect(toggleAgent).toHaveBeenCalledTimes(1);
    expect(ctrlPrevent).toHaveBeenCalled();

    handler(keyEvent({ key: "\\", metaKey: true }));
    expect(toggleAgent).toHaveBeenCalledTimes(2);

    toggleAgent.mockClear();
    handler(keyEvent({ key: "\\" }));
    expect(toggleAgent).not.toHaveBeenCalled();
  });

  it("未接线 toggleAgent 时不拦截 Ctrl/Cmd + \\", () => {
    const handler = createShortcutHandler(shortcutActions());
    const event = keyEvent({ key: "\\", ctrlKey: true });
    const prevent = vi.spyOn(event, "preventDefault");
    handler(event);
    expect(prevent).not.toHaveBeenCalled();
  });
});
