// @vitest-environment jsdom
import "../mock-sample-extraction";
/**
 * 控制台骨架：区域、分隔条、折叠后实例保留、视图路由与跳过链接。
 *
 * 对应设计稿 03-console-layout.md 与 08-test-migration.md §3。
 */
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/App.vue";
import { installCanvasMock, waitFor } from "./canvas-mock";

let mock: ReturnType<typeof installCanvasMock>;

beforeEach(() => {
  mock = installCanvasMock();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  window.localStorage.clear();
  window.sessionStorage.clear();
  // 关闭新手引导自动开始，避免气泡干扰骨架断言。
  window.localStorage.setItem(
    "audiolens.ui.v1",
    JSON.stringify({ version: 1, mode: "simple", tourDone: true, dismissedHints: [], dismissedExplainers: [] }),
  );
  const wav = fs.readFileSync(path.resolve("tests/fixtures/input/classroom.wav"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([wav]) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  mock.restore();
});

/**
 * 按文本查找按钮。
 *
 * @param wrapper 组件
 * @param label 文本
 * @returns 按钮
 */
function button(wrapper: ReturnType<typeof mount>, label: string) {
  return wrapper.findAll("button").find((entry) => entry.text().trim() === label);
}

describe("控制台骨架", () => {
  it("首页和专业工作台共用单个文件输入，返回首页不保留工作台导航", async () => {
    const wrapper = mount(App, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.findAll("#audiolens-file-input")).toHaveLength(1);
    expect(wrapper.get(".start-stage").text()).toContain("给声音升个级");
    expect(wrapper.find(".sidebar").exists()).toBe(false);
    await wrapper.get('[data-testid="open-studio"]').trigger("click");
    await flushPromises();
    expect(wrapper.get(".sidebar").isVisible()).toBe(true);
    expect(wrapper.findAll("#audiolens-file-input")).toHaveLength(1);
    await wrapper.get(".console-menu__home").trigger("click");
    await flushPromises();
    expect(wrapper.get(".start-stage").isVisible()).toBe(true);
    expect(wrapper.findAll(".stage-route__stop")).toHaveLength(4);
    expect(wrapper.find(".sidebar").exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get(".stage-key--select").element);
    wrapper.unmount();
  });

  it("五区域、四个分隔条与跳过链接齐备", async () => {
    const wrapper = mount(App, { attachTo: document.body });
    await wrapper.get('[data-testid="open-studio"]').trigger("click");
    await flushPromises();

    expect(wrapper.find(".console").exists()).toBe(true);
    expect(wrapper.find(".console__menu").exists()).toBe(true);
    expect(wrapper.find(".console__body").exists()).toBe(true);
    expect(wrapper.find(".console__left").exists()).toBe(true);
    expect(wrapper.find("#main-content").exists()).toBe(true);
    expect(wrapper.find(".console__right").exists()).toBe(true);

    const skipLink = wrapper.get("a.skip-link");
    expect(skipLink.text()).toContain("跳到主要内容");
    expect(skipLink.attributes("href")).toBe("#main-content");

    // 四类可调分隔条：左栏 / Agent 栏（显示区与 Agent 输入区在导入音频后出现）。
    const labels = wrapper.findAll('[role="separator"]').map((entry) => entry.attributes("aria-label"));
    expect(labels).toEqual(expect.arrayContaining(["调整左侧栏宽度", "调整 Agent 栏宽度"]));
    wrapper.unmount();
  });

  it("折叠左栏与 Agent 栏后实例仍在 DOM 中", async () => {
    const wrapper = mount(App, { attachTo: document.body });
    await wrapper.get('[data-testid="open-studio"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".sidebar").exists()).toBe(true);

    await button(wrapper, "视图")?.trigger("click");
    const collapseLeft = wrapper
      .findAll("button[role='menuitem']")
      .find((entry) => entry.text().trim() === "折叠左侧栏");
    await collapseLeft?.trigger("click");
    await flushPromises();
    expect(wrapper.find(".sidebar").exists()).toBe(true);
    expect(wrapper.find(".sidebar").isVisible()).toBe(false);

    await button(wrapper, "视图")?.trigger("click");
    const collapseAgent = wrapper
      .findAll("button[role='menuitem']")
      .find((entry) => entry.text().trim() === "折叠 Agent 栏");
    await collapseAgent?.trigger("click");
    await waitFor(() => wrapper.find(".agent-zone").exists());
    expect(wrapper.find(".agent-zone").exists()).toBe(true);
    expect(wrapper.find('[aria-label="Agent 栏"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("视图路由按音频与会话状态显隐显示坞、传输条与移动导航", async () => {
    const wrapper = mount(App, { attachTo: document.body });
    await flushPromises();

    // 未导入音频：显示坞与传输条都不渲染，窄屏导航不渲染（当前为宽屏）。
    expect(wrapper.find(".audio-workbench").exists()).toBe(false);
    expect(wrapper.find(".console__transport").exists()).toBe(false);
    expect(wrapper.find(".workbench__mobile-nav").exists()).toBe(false);

    const sample = wrapper.findAll("button").find((entry) => entry.text().trim() === "Melodic Dubstep");
    await sample?.trigger("click");
    await waitFor(() => wrapper.text().includes("诊断结果"), 20000);
    await waitFor(() => wrapper.find(".audio-workbench").exists() && wrapper.find(".sidebar").exists(), 10000);

    // 导入后：显示坞与传输条出现（工作区视图除外），显示区 / Agent 输入区分隔条齐备。
    expect(wrapper.find(".audio-workbench").exists()).toBe(true);
    expect(wrapper.find(".console__transport").exists()).toBe(true);
    expect(wrapper.find("#console-transport").exists()).toBe(true);
    expect(wrapper.find(".console__right").isVisible()).toBe(false);
    await wrapper.get('[data-testid="agent-toggle"]').trigger("click");
    await waitFor(() => wrapper.find(".agent-zone").exists());
    expect(wrapper.find(".console__right").isVisible()).toBe(true);
    const labels = wrapper.findAll('[role="separator"]').map((entry) => entry.attributes("aria-label"));
    expect(labels).toEqual(
      expect.arrayContaining(["调整左侧栏宽度", "调整 Agent 栏宽度", "调整显示区高度", "调整 Agent 输入区高度"]),
    );

    await button(wrapper, "工作区")?.trigger("click");
    await flushPromises();
    expect(wrapper.find(".console__transport").exists()).toBe(false);
    wrapper.unmount();
  });

  it("窄屏只渲染移动导航与一个 Agent 实例", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 360 });
    const wrapper = mount(App, { attachTo: document.body });
    window.dispatchEvent(new Event("resize"));
    await wrapper.get('[data-testid="open-studio"]').trigger("click");
    await waitFor(() => wrapper.find(".agent-zone").exists());

    expect(wrapper.findAll(".agent-zone")).toHaveLength(1);
    expect(wrapper.findAll('[aria-label="Agent 栏"]')).toHaveLength(1);
    expect(wrapper.find(".workbench__mobile-nav").exists()).toBe(true);
    expect(wrapper.find(".console__left").isVisible()).toBe(false);
    wrapper.unmount();
  });
});
