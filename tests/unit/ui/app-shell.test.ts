// @vitest-environment jsdom
import "../mock-sample-extraction";
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/App.vue";
import { t } from "../../../src/ui/i18n/zh-CN";
import { installCanvasMock, waitFor } from "./canvas-mock";

let mock: ReturnType<typeof installCanvasMock>;

/** 样片按钮文案。 */
const SAMPLE_LABEL = "Melodic Dubstep";

beforeEach(() => {
  mock = installCanvasMock();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  window.localStorage.clear();
  window.sessionStorage.clear();
  // 本用例不覆盖新手引导，预先标记已完成，避免引导气泡干扰其它交互。
  window.localStorage.setItem(
    "audiolens.ui.v1",
    JSON.stringify({ version: 1, mode: "simple", tourDone: true, dismissedHints: [], dismissedExplainers: [] }),
  );
  // jsdom 无法解码真实音频，用夹具 WAV 字节替代样片静态资源。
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

/**
 * 打开菜单条下拉菜单并点击指定菜单项。
 *
 * @param wrapper 组件
 * @param menu 菜单名
 * @param item 菜单项名
 */
async function menuItem(wrapper: ReturnType<typeof mount>, menu: string, item: string): Promise<void> {
  await button(wrapper, menu)?.trigger("click");
  const target = wrapper.findAll("button[role='menuitem']").find((entry) => entry.text().trim() === item);
  await target?.trigger("click");
  await flushPromises();
}

describe("App 三栏工作台", () => {
  it("导入样片、导航、主题、设置与布局交互", async () => {
    const wrapper = mount(App, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.get("h1").text()).toContain("声镜");
    const sample = wrapper.findAll("button").find((entry) => entry.text().trim() === SAMPLE_LABEL);
    await sample?.trigger("click");
    await waitFor(() => wrapper.text().includes("诊断结果"), 20000);
    await waitFor(() => wrapper.text().includes("文件信息"), 20000);

    await menuItem(wrapper, "视图", "切换明暗主题");
    expect(document.documentElement.dataset.theme).toBe("light");
    await menuItem(wrapper, "视图", "切换明暗主题");
    expect(document.documentElement.dataset.theme).toBe("dark");

    await wrapper.get('[aria-label="设置"]').trigger("click");
    await waitFor(() => wrapper.find('[role="dialog"]').exists(), 10000);
    expect(wrapper.get('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.get('[role="dialog"] .model-list__offline').text()).toBe("当前离线，仅在本机调音");
    expect(wrapper.text()).not.toContain("API Key");
    await wrapper.get('[role="dialog"] .al-dialog__close').trigger("click");
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);

    const separator = wrapper.get('[role="separator"]');
    await separator.trigger("keydown", { key: "ArrowRight" });
    expect(separator.attributes("aria-valuenow")).toBe("268");
    await menuItem(wrapper, "视图", "折叠左侧栏");
    expect(wrapper.find(".sidebar").isVisible()).toBe(false);
    await wrapper.get('[aria-label="展开左侧栏"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".sidebar").isVisible()).toBe(true);
    await menuItem(wrapper, "视图", "恢复默认布局");

    await button(wrapper, "进入参数")?.trigger("click");
    await waitFor(() => wrapper.find('[data-testid="preset-gallery"]').exists(), 10000);
    expect(wrapper.text()).toContain("增强强度");
    expect(wrapper.find("#intent-input-text").exists()).toBe(false);
    await button(wrapper, t("step.verify"))?.trigger("click");
    await waitFor(() => wrapper.text().includes("还没有处理结果"), 10000);
    expect(wrapper.text()).toContain("还没有处理结果");

    await wrapper.get(".console__view .al-button--primary").trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="preset-gallery"]').exists()).toBe(true);
    await wrapper.get('[data-testid="preset-apply-general-enhance"]').trigger("click");
    await waitFor(() => wrapper.text().includes("指标变化"), 30000);
    expect(wrapper.text()).toContain("处理前后对比");
    await wrapper.get(".verdict .al-button").trigger("click");
    await flushPromises();
    await wrapper.get('[data-testid="preset-undo"]').trigger("click");
    expect(wrapper.text()).toContain("已撤销内置预设");
    await button(wrapper, "工作区")?.trigger("click");
    await waitFor(() => wrapper.find('[data-testid="workspace-root"]').exists(), 10000);
    expect(wrapper.get('[data-testid="workspace-root"]').text()).toContain(t("workspace.videoHint"));
    await button(wrapper, "导入")?.trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="showcase"]').text()).toContain(SAMPLE_LABEL);

    const agentInput = wrapper.get("#agent-input");
    await agentInput.setValue("帮我诊断一下");
    await button(wrapper, "发送")?.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("诊断结果已在");

    await wrapper.get('[role="switch"][aria-label="执行前确认"]').trigger("click");
    await agentInput.setValue("让声音更清楚一点");
    await button(wrapper, "发送")?.trigger("click");
    await waitFor(() => wrapper.find('[data-testid="agent-select-1"]').exists(), 30000);
    expect(wrapper.get('[data-testid="agent-candidate-details"]').attributes("open")).toBeDefined();
    await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
    expect(wrapper.get('[data-testid="agent-local-diff"]').findAll(".agent-pending__row").length).toBeGreaterThan(0);
    expect(wrapper.find('[data-testid="agent-pending"]').exists()).toBe(false);
    await wrapper.get('[data-testid="agent-withdraw"]').trigger("click");
    await wrapper.get('[data-testid="agent-reject-none"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".agent-txn").exists()).toBe(false);
    expect(wrapper.text()).toContain("本轮挑战不再作为最终方案");

    await button(wrapper, "一键复位演示")?.trigger("click");
    await flushPromises();
    document.querySelector<HTMLButtonElement>('[data-testid="session-cancel"]')?.click();
    await flushPromises();
    expect(wrapper.text()).toContain("本轮挑战不再作为最终方案");
    expect(wrapper.text()).toContain(SAMPLE_LABEL + ".mp4");
    await button(wrapper, "一键复位演示")?.trigger("click");
    await flushPromises();
    document.querySelector<HTMLButtonElement>('[data-testid="session-confirm"]')?.click();
    await flushPromises();
    expect(wrapper.find(".start-stage").exists()).toBe(true);
    await wrapper.get('[data-testid="open-studio"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("尚未导入音频");

    const undoButton = wrapper.get('[data-testid="undo-button"]');
    expect(undoButton.attributes("disabled")).toBeDefined();
    await wrapper.get('[data-testid="shortcuts-button"]').trigger("click");
    expect(wrapper.get('[data-testid="shortcuts-dialog"]').text()).toContain("Ctrl/Cmd + Z");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="shortcuts-dialog"]').exists()).toBe(false);
    wrapper.unmount();
  }, 60000);
});
