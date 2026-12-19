// @vitest-environment jsdom
/**
 * PopoverMenu：触发器、列表状态、键盘导航、选中、禁用项、外部点击与首字母定位。
 */
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import PopoverMenu from "../../../../src/ui/primitives/PopoverMenu.vue";

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta", description: "第二项说明", icon: "wave" },
  { value: "c", label: "Gamma", disabled: true },
  { value: "d", label: "Delta" },
] as const;

const wrappers: VueWrapper[] = [];

/**
 * 挂载 PopoverMenu。
 *
 * @param modelValue 当前值
 * @param extra 额外 props
 * @returns 包装器
 */
function mountMenu(modelValue = "a", extra: Record<string, string> = {}): VueWrapper {
  const wrapper = mount(PopoverMenu, {
    props: { modelValue, options: OPTIONS, ariaLabel: "选择", ...extra },
    attachTo: document.body,
  });
  wrappers.push(wrapper);
  return wrapper;
}

/**
 * 读取 Teleport 到 body 的列表。
 *
 * @returns 列表元素或 null
 */
function list(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="listbox"]');
}

/**
 * 读取列表中的全部选项。
 *
 * @returns 选项元素数组
 */
function optionEls(): Element[] {
  return Array.from(list()?.querySelectorAll('[role="option"]') ?? []);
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
});

describe("PopoverMenu", () => {
  it("渲染触发器：aria 属性、当前项文案与 chevron 图标", () => {
    const wrapper = mountMenu("b");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    expect(trigger.attributes("aria-haspopup")).toBe("listbox");
    expect(trigger.attributes("aria-expanded")).toBe("false");
    expect(trigger.attributes("aria-label")).toBe("选择");
    expect(trigger.get(".al-popover-menu__value").text()).toBe("Beta");
    expect(trigger.get("svg path").attributes("d")).toBe("M4 6 L8 10 L12 6");
    expect(list()).toBeNull();
  });

  it("无匹配项时显示 placeholder，其次 ariaLabel", () => {
    const withPlaceholder = mountMenu("zzz", { placeholder: "未选择" });
    expect(withPlaceholder.get(".al-popover-menu__value").text()).toBe("未选择");
    const withoutPlaceholder = mountMenu("zzz");
    expect(withoutPlaceholder.get(".al-popover-menu__value").text()).toBe("选择");
  });

  it("点击触发器打开列表：选项、选中态、禁用态与活动项", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    await trigger.trigger("click");
    await settle();
    expect(trigger.attributes("aria-expanded")).toBe("true");
    const options = optionEls();
    expect(options).toHaveLength(4);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(options[0]?.classList.contains("al-popover-menu__option--selected")).toBe(true);
    expect(options[0]?.querySelector(".al-popover-menu__check")).not.toBeNull();
    expect(options[1]?.classList.contains("al-popover-menu__option--two-line")).toBe(true);
    expect(options[1]?.querySelector(".al-popover-menu__description")?.textContent?.trim()).toBe("第二项说明");
    expect(options[1]?.querySelector(".al-popover-menu__icon")).not.toBeNull();
    expect(options[2]?.getAttribute("aria-disabled")).toBe("true");
    expect(options[2]?.classList.contains("al-popover-menu__option--disabled")).toBe(true);
    expect(options[3]?.getAttribute("aria-selected")).toBe("false");
    expect(trigger.attributes("aria-controls")).toBe(list()?.id);
    expect(trigger.attributes("aria-activedescendant")).toBe(options[0]?.id);
  });

  it("Enter / Space / ↓ 打开列表", async () => {
    for (const key of ["Enter", " ", "ArrowDown"]) {
      const wrapper = mountMenu();
      await wrapper.get("button.al-popover-menu__trigger").trigger("keydown", { key });
      await settle();
      expect(list(), key).not.toBeNull();
    }
  });

  it("↑ / ↓ 移动活动项，跳过禁用项并首尾循环", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    await trigger.trigger("keydown", { key: "ArrowDown" });
    await settle();
    const options = optionEls();
    expect(trigger.attributes("aria-activedescendant")).toBe(options[0]?.id);
    await trigger.trigger("keydown", { key: "ArrowDown" });
    expect(trigger.attributes("aria-activedescendant")).toBe(options[1]?.id);
    await trigger.trigger("keydown", { key: "ArrowDown" });
    expect(trigger.attributes("aria-activedescendant")).toBe(options[3]?.id);
    await trigger.trigger("keydown", { key: "ArrowDown" });
    expect(trigger.attributes("aria-activedescendant")).toBe(options[0]?.id);
    await trigger.trigger("keydown", { key: "ArrowUp" });
    expect(trigger.attributes("aria-activedescendant")).toBe(options[3]?.id);
  });

  it("Enter 选中活动项：emit、关闭并归还焦点", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    const button = trigger.element as HTMLButtonElement;
    button.focus();
    await trigger.trigger("keydown", { key: "ArrowDown" });
    await trigger.trigger("keydown", { key: "ArrowDown" });
    await trigger.trigger("keydown", { key: "Enter" });
    await settle();
    expect(wrapper.emitted("update:modelValue")).toEqual([["b"]]);
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(list()).toBeNull();
    expect(trigger.attributes("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("Esc 关闭并把焦点还给触发器", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    const button = trigger.element as HTMLButtonElement;
    await trigger.trigger("click");
    await settle();
    button.blur();
    await trigger.trigger("keydown", { key: "Escape" });
    await settle();
    expect(list()).toBeNull();
    expect(trigger.attributes("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("点击外部关闭菜单", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    await trigger.trigger("click");
    await settle();
    expect(list()).not.toBeNull();
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(list()).toBeNull();
    expect(trigger.attributes("aria-expanded")).toBe("false");
  });

  it("点击选项选中并关闭", async () => {
    const wrapper = mountMenu("a");
    await wrapper.get("button.al-popover-menu__trigger").trigger("click");
    await settle();
    optionEls()[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(wrapper.emitted("update:modelValue")).toEqual([["b"]]);
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(list()).toBeNull();
  });

  it("禁用项不可选且菜单保持打开", async () => {
    const wrapper = mountMenu("a");
    await wrapper.get("button.al-popover-menu__trigger").trigger("click");
    await settle();
    optionEls()[2]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    expect(list()).not.toBeNull();
  });

  it("指针悬停移动活动项", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    await trigger.trigger("click");
    await settle();
    const options = optionEls();
    options[3]?.dispatchEvent(new MouseEvent("mouseenter"));
    await settle();
    expect(trigger.attributes("aria-activedescendant")).toBe(options[3]?.id);
    expect(options[3]?.classList.contains("al-popover-menu__option--active")).toBe(true);
  });

  it("输入拉丁字符做首字母定位并跳过禁用项", async () => {
    const wrapper = mountMenu("a");
    const trigger = wrapper.get("button.al-popover-menu__trigger");
    await trigger.trigger("keydown", { key: "ArrowDown" });
    await settle();
    const options = optionEls();
    await trigger.trigger("keydown", { key: "d" });
    expect(trigger.attributes("aria-activedescendant")).toBe(options[3]?.id);
    await trigger.trigger("keydown", { key: "G" });
    expect(trigger.attributes("aria-activedescendant")).toBe(options[3]?.id);
  });
});
