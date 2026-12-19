// @vitest-environment jsdom
/**
 * Tooltip：悬停延迟、聚焦立即显示、指针移出延迟关闭、Esc 关闭、定位翻转与退化包裹。
 */
import { mount, type VueWrapper } from "@vue/test-utils";
import { h, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tooltip from "../../../../src/ui/primitives/Tooltip.vue";

const SHOW_DELAY_MS = 200;
const HIDE_DELAY_MS = 80;

const wrappers: VueWrapper[] = [];

/**
 * 挂载 Tooltip。
 *
 * @param slot 触发元素插槽
 * @param content 提示文案
 * @returns 包装器
 */
function mountTooltip(slot = '<button type="button" class="trigger">触发</button>', content = "提示文案"): VueWrapper {
  const wrapper = mount(Tooltip, {
    props: { content },
    slots: { default: slot },
    attachTo: document.body,
  });
  wrappers.push(wrapper);
  return wrapper;
}

/**
 * 读取 Teleport 到 body 的提示元素。
 *
 * @returns 提示元素或 null
 */
function tooltip(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="tooltip"]');
}

/**
 * 等待渲染与定位两次微任务。
 */
async function settle(): Promise<void> {
  await nextTick();
  await nextTick();
}

/**
 * 用固定矩形替换元素测量结果。
 *
 * @param triggerRect 触发元素矩形
 * @param tooltipRect 提示元素矩形
 */
function mockRects(triggerRect: DOMRect, tooltipRect: DOMRect): void {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function getRect(this: Element) {
    return this.getAttribute("role") === "tooltip" ? tooltipRect : triggerRect;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) {
    wrapper.unmount();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("Tooltip", () => {
  it("默认不渲染提示，触发元素不挂 aria-describedby", () => {
    const wrapper = mountTooltip();
    expect(tooltip()).toBeNull();
    expect(wrapper.get("button.trigger").attributes("aria-describedby")).toBeUndefined();
  });

  it("悬停 200ms 后显示并给触发元素挂 aria-describedby", async () => {
    const wrapper = mountTooltip();
    const trigger = wrapper.get("button.trigger");
    await trigger.trigger("mouseenter");
    vi.advanceTimersByTime(SHOW_DELAY_MS - 1);
    await settle();
    expect(tooltip()).toBeNull();
    vi.advanceTimersByTime(1);
    await settle();
    const tip = tooltip();
    expect(tip).not.toBeNull();
    expect(tip?.textContent?.trim()).toBe("提示文案");
    expect(tip?.id).toBeTruthy();
    expect(trigger.attributes("aria-describedby")).toBe(tip?.id);
  });

  it("键盘聚焦立即显示（不推进定时器）", async () => {
    const wrapper = mountTooltip();
    const trigger = wrapper.get("button.trigger");
    (trigger.element as HTMLElement).focus();
    await settle();
    expect(tooltip()).not.toBeNull();
    expect(trigger.attributes("aria-describedby")).toBe(tooltip()?.id);
  });

  it("指针移出 80ms 后关闭", async () => {
    const wrapper = mountTooltip();
    const trigger = wrapper.get("button.trigger");
    await trigger.trigger("mouseenter");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await settle();
    expect(tooltip()).not.toBeNull();
    await trigger.trigger("mouseleave");
    vi.advanceTimersByTime(HIDE_DELAY_MS - 1);
    await settle();
    expect(tooltip()).not.toBeNull();
    vi.advanceTimersByTime(1);
    await settle();
    expect(tooltip()).toBeNull();
    expect(trigger.attributes("aria-describedby")).toBeUndefined();
  });

  it("焦点离开后关闭", async () => {
    const wrapper = mountTooltip();
    const trigger = wrapper.get("button.trigger").element as HTMLElement;
    trigger.focus();
    await settle();
    expect(tooltip()).not.toBeNull();
    trigger.blur();
    await settle();
    expect(tooltip()).toBeNull();
  });

  it("焦点仍在触发元素内时指针移出不关闭", async () => {
    const wrapper = mountTooltip();
    const trigger = wrapper.get("button.trigger");
    (trigger.element as HTMLElement).focus();
    await settle();
    await trigger.trigger("mouseleave");
    vi.advanceTimersByTime(HIDE_DELAY_MS);
    await settle();
    expect(tooltip()).not.toBeNull();
  });

  it("Esc 关闭", async () => {
    const wrapper = mountTooltip();
    const trigger = wrapper.get("button.trigger");
    await trigger.trigger("mouseenter");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await settle();
    expect(tooltip()).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(tooltip()).toBeNull();
  });

  it("默认在触发元素上方 6px 且水平居中", async () => {
    mockRects(new DOMRect(100, 300, 60, 28), new DOMRect(0, 0, 120, 24));
    const wrapper = mountTooltip();
    await wrapper.get("button.trigger").trigger("mouseenter");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await settle();
    const tip = tooltip();
    expect(tip?.classList.contains("al-tooltip--above")).toBe(true);
    expect(tip?.style.top).toBe("270px");
    expect(tip?.style.left).toBe("70px");
  });

  it("上方空间不足时翻到下方", async () => {
    mockRects(new DOMRect(100, 10, 60, 28), new DOMRect(0, 0, 120, 24));
    const wrapper = mountTooltip();
    await wrapper.get("button.trigger").trigger("mouseenter");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await settle();
    const tip = tooltip();
    expect(tip?.classList.contains("al-tooltip--below")).toBe(true);
    expect(tip?.style.top).toBe("44px");
  });

  it("触发元素自带 aria-describedby 时合并", async () => {
    const wrapper = mountTooltip('<button type="button" class="trigger" aria-describedby="err-1">触发</button>');
    const trigger = wrapper.get("button.trigger");
    await trigger.trigger("focusin");
    await settle();
    expect(trigger.attributes("aria-describedby")).toBe(`err-1 ${tooltip()?.id}`);
  });

  it("克隆后触发元素原有的监听仍然生效", async () => {
    const onEnter = vi.fn();
    const wrapper = mount(Tooltip, {
      props: { content: "提示文案" },
      slots: {
        default: () => h("button", { type: "button", class: "trigger", onMouseenter: onEnter }, "触发"),
      },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await wrapper.get("button.trigger").trigger("mouseenter");
    expect(onEnter).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await settle();
    expect(tooltip()).not.toBeNull();
  });

  it("插槽不是单个元素时退化为 span.al-tooltip-anchor", async () => {
    const wrapper = mountTooltip('<span class="a">甲</span><span class="b">乙</span>');
    const anchor = wrapper.get("span.al-tooltip-anchor");
    expect(anchor.findAll("span")).toHaveLength(2);
    await anchor.trigger("mouseenter");
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    await settle();
    const tip = tooltip();
    expect(tip).not.toBeNull();
    expect(anchor.attributes("aria-describedby")).toBe(tip?.id);
  });
});
