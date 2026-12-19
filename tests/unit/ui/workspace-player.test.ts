// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WorkspaceAudioPlayer from "../../../src/ui/components/WorkspaceAudioPlayer.vue";

/**
 * 挂载播放器。
 *
 * @returns 包装器
 */
function mountPlayer() {
  return mount(WorkspaceAudioPlayer, {
    props: { src: "blob:audiolens-test", fileName: "测试录音.mp3" },
  });
}

describe("工作区内置音频播放器", () => {
  beforeEach(() => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
  });

  it("渲染文件名、进度、音量与关闭按钮", () => {
    const wrapper = mountPlayer();
    expect(wrapper.get('[data-testid="workspace-player"]').text()).toContain("测试录音.mp3");
    expect(wrapper.find('[data-testid="workspace-player-seek"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workspace-player-volume"]').exists()).toBe(true);
    expect(wrapper.find("audio").attributes("src")).toBe("blob:audiolens-test");
    wrapper.unmount();
  });

  it("播放与暂停按钮切换并调用媒体元素", async () => {
    const wrapper = mountPlayer();
    const audio = wrapper.get("audio").element as HTMLAudioElement;
    const toggle = wrapper.get('[data-testid="workspace-player-toggle"]');
    await toggle.trigger("click");
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    await wrapper.get("audio").trigger("play");
    expect(toggle.text()).toBe("暂停");
    Object.defineProperty(audio, "paused", { value: false, configurable: true });
    await toggle.trigger("click");
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    await wrapper.get("audio").trigger("pause");
    expect(toggle.text()).toBe("播放");
    wrapper.unmount();
  });

  it("元数据就绪后启用进度并显示总时长", async () => {
    const wrapper = mountPlayer();
    const audio = wrapper.get("audio").element as HTMLAudioElement;
    Object.defineProperty(audio, "duration", { value: 125, configurable: true });
    await wrapper.get("audio").trigger("loadedmetadata");
    const seek = wrapper.get('[data-testid="workspace-player-seek"]');
    expect((seek.element as HTMLInputElement).max).toBe("125");
    expect(seek.attributes("disabled")).toBeUndefined();
    expect(wrapper.text()).toContain("2:05");
    wrapper.unmount();
  });

  it("音量调节写入媒体元素", async () => {
    const wrapper = mountPlayer();
    const audio = wrapper.get("audio").element as HTMLAudioElement;
    const volume = wrapper.get('[data-testid="workspace-player-volume"]');
    (volume.element as HTMLInputElement).value = "0.4";
    await volume.trigger("input");
    expect(audio.volume).toBeCloseTo(0.4, 5);
    wrapper.unmount();
  });

  it("播放失败时显示错误提示", async () => {
    HTMLMediaElement.prototype.play = vi.fn().mockRejectedValue(new Error("blocked"));
    const wrapper = mountPlayer();
    await wrapper.get('[data-testid="workspace-player-toggle"]').trigger("click");
    await Promise.resolve();
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[role="alert"]').text()).toContain("无法播放该音频");
    wrapper.unmount();
  });

  it("关闭按钮触发 close 事件", async () => {
    const wrapper = mountPlayer();
    const close = wrapper.findAll("button").find((button) => button.text() === "关闭");
    expect(close).toBeTruthy();
    await close?.trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });
});
