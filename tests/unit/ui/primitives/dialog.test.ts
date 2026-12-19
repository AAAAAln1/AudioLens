// @vitest-environment jsdom
/**
 * Dialog：渲染、尺寸档位、焦点移入与归还、Tab 循环、Esc 与遮罩关闭。
 */
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import Dialog from "../../../../src/ui/primitives/Dialog.vue";

type DialogProps = {
  open?: boolean;
  title?: string;
  size?: "sm" | "md" | "lg";
  closeOnBackdrop?: boolean;
};

const wrappers: VueWrapper[] = [];

/**
 * 挂载 Dialog。
 *
 * @param props 对话框 props
 * @param slots 插槽
 * @returns 包装器
 */
function mountDialog(props: DialogProps = {}, slots: Record<string, string> = {}): VueWrapper {
  const wrapper = mount(Dialog, {
    props: { open: false, title: "标题", ...props },
    slots,
    attachTo: document.body,
  });
  wrappers.push(wrapper);
  return wrapper;
}

/**
 * 读取 Teleport 到 body 的对话框。
 *
 * @returns 对话框元素或 null
 */
function dialogEl(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="dialog"]');
}

/**
 * 等待两次微任务。
 */
async function settle(): Promise<void> {
  await nextTick();
  await nextTick();
}

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) {
    wrapper.unmount();
  }
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("Dialog", () => {
  it("open 为 false 时不渲染任何 DOM", () => {
    mountDialog();
    expect(dialogEl()).toBeNull();
    expect(document.body.querySelector(".al-dialog-backdrop")).toBeNull();
  });

  it("打开时渲染标题、关闭按钮、主体与页脚", async () => {
    mountDialog(
      { open: true },
      { default: '<p class="body-text">主体</p>', footer: '<button type="button" class="ok">确定</button>' },
    );
    await settle();
    const dialog = dialogEl();
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    const title = dialog?.querySelector(".al-dialog__title");
    expect(title?.textContent).toBe("标题");
    expect(dialog?.getAttribute("aria-labelledby")).toBe(title?.id);
    const close = dialog?.querySelector<HTMLButtonElement>(".al-dialog__close");
    expect(close?.getAttribute("aria-label")).toBe("关闭");
    expect(close?.querySelector("svg path")?.getAttribute("d")).toBe("M4 4 L12 12 M12 4 L4 12");
    expect(dialog?.querySelector(".al-dialog__body .body-text")?.textContent).toBe("主体");
    expect(dialog?.querySelector(".al-dialog__footer .ok")?.textContent).toBe("确定");
  });

  it("没有 footer 插槽时不渲染页脚", async () => {
    mountDialog({ open: true });
    await settle();
    expect(document.body.querySelector(".al-dialog__footer")).toBeNull();
  });

  it("size 决定宽度档位类名", async () => {
    const wrapper = mountDialog({ open: true });
    await settle();
    expect(dialogEl()?.classList.contains("al-dialog--md")).toBe(true);
    await wrapper.setProps({ size: "sm" });
    expect(dialogEl()?.classList.contains("al-dialog--sm")).toBe(true);
    await wrapper.setProps({ size: "lg" });
    expect(dialogEl()?.classList.contains("al-dialog--lg")).toBe(true);
  });

  it("打开时聚焦关闭按钮，关闭后归还焦点", async () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const wrapper = mountDialog();
    await wrapper.setProps({ open: true });
    await settle();
    expect(document.activeElement).toBe(document.body.querySelector(".al-dialog__close"));
    await wrapper.setProps({ open: false });
    await settle();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("Tab / Shift+Tab 在对话框内循环", async () => {
    mountDialog(
      { open: true },
      {
        default: '<button type="button" class="first">一</button>',
        footer: '<button type="button" class="last">二</button>',
      },
    );
    await settle();
    const dialog = dialogEl();
    const closeButton = dialog?.querySelector<HTMLElement>(".al-dialog__close");
    const last = dialog?.querySelector<HTMLElement>(".last");
    last?.focus();
    dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(closeButton);
    closeButton?.focus();
    dialog?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(last);
  });

  it("焦点落到对话框外时 Tab 拉回首个控件", async () => {
    mountDialog({ open: true }, { default: '<button type="button" class="first">一</button>' });
    await settle();
    const dialog = dialogEl();
    (document.activeElement as HTMLElement | null)?.blur();
    dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(dialog?.querySelector(".al-dialog__close"));
  });

  it("Esc 关闭并阻止冒泡到全局", async () => {
    const wrapper = mountDialog({ open: true });
    await settle();
    const globalHandler = vi.fn();
    document.addEventListener("keydown", globalHandler);
    document.body
      .querySelector(".al-dialog__close")
      ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(globalHandler).not.toHaveBeenCalled();
    document.removeEventListener("keydown", globalHandler);
  });

  it("点击遮罩关闭", async () => {
    const wrapper = mountDialog({ open: true });
    await settle();
    document.body.querySelector(".al-dialog-backdrop")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("closeOnBackdrop 为 false 时点击遮罩不关闭", async () => {
    const wrapper = mountDialog({ open: true, closeOnBackdrop: false });
    await settle();
    document.body.querySelector(".al-dialog-backdrop")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(wrapper.emitted("close")).toBeUndefined();
  });

  it("点击对话框内容不关闭", async () => {
    const wrapper = mountDialog({ open: true }, { default: '<p class="body-text">主体</p>' });
    await settle();
    document.body.querySelector(".body-text")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(wrapper.emitted("close")).toBeUndefined();
  });

  it("点击关闭按钮发出 close", async () => {
    const wrapper = mountDialog({ open: true });
    await settle();
    document.body.querySelector<HTMLElement>(".al-dialog__close")?.click();
    await settle();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
