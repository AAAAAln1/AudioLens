// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AudioLensError } from "../../../src/core/errors";

const mocks = vi.hoisted(() => ({
  openWorkspaceDirectory: vi.fn(),
  runWorkspaceBatch: vi.fn(),
}));

vi.mock("../../../src/app/workspace/fs-access", () => ({
  openWorkspaceDirectory: mocks.openWorkspaceDirectory,
}));

vi.mock("../../../src/app/workspace/batch", () => ({
  runWorkspaceBatch: mocks.runWorkspaceBatch,
}));

import WorkspaceView from "../../../src/ui/views/WorkspaceView.vue";

/**
 * 构造可枚举的假工作区句柄。
 *
 * @returns 句柄
 */
function fakeHandle() {
  return {
    rootName: "素材库",
    listFiles: async () => [
      { path: "a.wav", name: "a.wav", size: 10, kind: "audio" as const },
      { path: "note.txt", name: "note.txt", size: 2, kind: "other" as const },
    ],
    readFile: async () => new File([], "a.wav"),
    writeFile: async () => undefined,
    createOutputDirectory: async () => undefined,
  };
}

beforeEach(() => {
  mocks.openWorkspaceDirectory.mockReset();
  mocks.runWorkspaceBatch.mockReset();
});

describe("WorkspaceView 分支", () => {
  it("目录选择成功后显示根目录、文件与统计", async () => {
    mocks.openWorkspaceDirectory.mockResolvedValue(fakeHandle());
    const wrapper = mount(WorkspaceView);
    const choose = wrapper.findAll("button").find((button) => button.text() === "选择工作区目录");
    await choose?.trigger("click");
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("素材库");
    expect(wrapper.get('[data-testid="workspace-files"]').text()).toContain("a.wav");
    expect(wrapper.get('[data-testid="workspace-stats"]').text()).toContain("2");
    wrapper.unmount();
  });

  it("批量处理抛错时展示错误并恢复可运行状态", async () => {
    mocks.runWorkspaceBatch.mockRejectedValue(new AudioLensError("WORKER_ERROR", "批量失败"));
    const wrapper = mount(WorkspaceView);
    await wrapper.find('[data-testid="workspace-drop"]').trigger("drop", {
      dataTransfer: { files: [new File(["abc"], "a.wav")] },
    });
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="workspace-start"]').trigger("click");
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("批量失败");
    expect(wrapper.get('[data-testid="workspace-start"]').attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("取消批量处理会中止信号并展示取消结果", async () => {
    mocks.runWorkspaceBatch.mockImplementation(
      (options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            reject(new AudioLensError("WORKSPACE_CANCELLED", "已取消批量处理"));
          });
        }),
    );
    const wrapper = mount(WorkspaceView);
    await wrapper.find('[data-testid="workspace-drop"]').trigger("drop", {
      dataTransfer: { files: [new File(["abc"], "a.wav")] },
    });
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="workspace-start"]').trigger("click");
    await wrapper.vm.$nextTick();
    const cancel = wrapper.findAll("button").find((button) => button.text() === "取消批量处理");
    expect(cancel).toBeTruthy();
    await cancel?.trigger("click");
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("已取消批量处理");
    expect(wrapper.findAll("button").some((button) => button.text() === "取消批量处理")).toBe(false);
    wrapper.unmount();
  });
});
