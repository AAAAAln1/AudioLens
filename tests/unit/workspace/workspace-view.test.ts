// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import WorkspaceView from "../../../src/ui/views/WorkspaceView.vue";
import MuxApproval from "../../../src/ui/components/MuxApproval.vue";

describe("WorkspaceView", () => {
  it("拖拽文件后显示列表与统计，输出目录写入回退报错", async () => {
    const wrapper = mount(WorkspaceView);
    const input = wrapper.find('[data-testid="workspace-file-input"]');
    expect(input.exists()).toBe(true);
    await wrapper.find('[data-testid="workspace-drop"]').trigger("drop", {
      dataTransfer: { files: [new File(["abc"], "classroom.wav"), new File(["defgh"], "clip.mp4")] },
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="workspace-files"]').text()).toContain("classroom.wav");
    expect(wrapper.find('[data-testid="workspace-stats"]').text()).toContain("2 个文件");
    await wrapper.get("#workspace-output").setValue("out");
    const create = wrapper.findAll("button").find((button) => button.text() === "创建输出目录");
    await create?.trigger("click");
    expect(wrapper.text()).toContain("回退路径不支持创建输出目录");
    wrapper.unmount();
  });

  it("工作区目录选择失败时显示类型化错误", async () => {
    const original = (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = async () => {
      throw new Error("denied");
    };
    const wrapper = mount(WorkspaceView);
    const choose = wrapper.findAll("button").find((button) => button.text() === "选择工作区目录");
    await choose?.trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("denied");
    if (original) {
      (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker = original;
    } else {
      delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    }
    wrapper.unmount();
  });

  it("批量处理队列运行并展示逐文件结果", async () => {
    const wrapper = mount(WorkspaceView);
    await wrapper.find('[data-testid="workspace-drop"]').trigger("drop", {
      dataTransfer: { files: [new File(["abc"], "a.wav"), new File(["defgh"], "b.wav")] },
    });
    await wrapper.vm.$nextTick();
    await wrapper.get("#workspace-output").setValue("out");
    const start = wrapper.get('[data-testid="workspace-start"]');
    expect(start.attributes("disabled")).toBeUndefined();
    await start.trigger("click");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await wrapper.vm.$nextTick();
    await expect(wrapper.get('[data-testid="workspace-summary"]').text()).toContain("批量处理完成");
    const results = wrapper.get('[data-testid="workspace-results"]');
    expect(results.text()).toContain("a.wav");
    expect(results.text()).toContain("b.wav");
    expect(wrapper.text()).toContain("失败");
    wrapper.unmount();
  });

  it("仅视频行提供处理入口，点击后选中对应原文件", async () => {
    const wrapper = mount(WorkspaceView);
    const video = new File(["clip"], "clip.mp4", { type: "video/mp4" });
    await wrapper.get('[data-testid="workspace-drop"]').trigger("drop", {
      dataTransfer: { files: [new File(["audio"], "audio.wav"), video] },
    });
    await flushPromises();
    const files = wrapper.get('[data-testid="workspace-files"]');
    expect(files.text()).toContain("audio.wav");
    expect(files.findAll("button")).toHaveLength(1);
    const open = files.get("button");
    expect(open.element.closest("li")?.textContent).toContain(video.name);
    expect(open.text()).toBe("处理视频");
    expect(wrapper.emitted("select")).toBeUndefined();
    await open.trigger("click");
    await flushPromises();
    expect(wrapper.emitted("select")).toHaveLength(1);
    expect(wrapper.emitted("select")?.[0]?.[0]).toBe(video);
    expect(wrapper.findComponent(MuxApproval).exists()).toBe(false);
    wrapper.unmount();
  });

  it("单轨确认无需勾选，取消不会触发下载", async () => {
    const wrapper = mount(MuxApproval, { props: { token: "single", multiple: false } });
    expect(wrapper.find(".video-dialog__warning").exists()).toBe(false);
    expect(wrapper.find('[data-testid="mux-check"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="mux-confirm"]').attributes("disabled")).toBeUndefined();
    await wrapper.get("button[data-initial-focus]").trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("approve")).toBeUndefined();
    wrapper.unmount();
  });

  it("单轨也需明确点击确认才提交令牌", async () => {
    const wrapper = mount(MuxApproval, { props: { token: "single", multiple: false } });
    expect(wrapper.emitted("approve")).toBeUndefined();
    await wrapper.get('[data-testid="mux-confirm"]').trigger("click");
    expect(wrapper.emitted("approve")).toEqual([["single"]]);
    wrapper.unmount();
  });

  it("多轨提示其他轨道不会写入，勾选后才可携带当前令牌确认", async () => {
    const token = "multi-track-export";
    const wrapper = mount(MuxApproval, { props: { token, multiple: true } });
    expect(wrapper.get(".video-dialog__warning").text()).toBe("仅保留首条画面和调好的第一条音轨，其他轨道不会写入。");
    const confirm = wrapper.get('[data-testid="mux-confirm"]');
    expect(confirm.attributes("disabled")).toBeDefined();
    await confirm.trigger("click");
    expect(wrapper.emitted("approve")).toBeUndefined();
    await wrapper.get('[data-testid="mux-check"]').setValue(true);
    expect(confirm.attributes("disabled")).toBeUndefined();
    await confirm.trigger("click");
    expect(wrapper.emitted("approve")).toEqual([[token]]);
    expect(wrapper.emitted("cancel")).toBeUndefined();
    wrapper.unmount();
  });
});
