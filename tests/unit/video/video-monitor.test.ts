// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref, shallowRef } from "vue";
import { monitorKey } from "../../../src/app/monitor";
import VideoMonitor from "../../../src/ui/components/VideoMonitor.vue";

const sampleRate = 48000;
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountMonitor(poster = "poster.jpg") {
  const file = new File([], "preview.mp4", { type: "video/mp4" });
  const createObjectURL = vi.fn((source: File) => `blob:${source.name}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const state = ref({ playheadSample: 0 });
  const transport = ref({ playing: false, rate: 1 });
  const wrapper = mount(VideoMonitor, {
    attachTo: document.body,
    props: { file, sampleRate, poster },
    global: { provide: { [monitorKey]: shallowRef({ state, transport }) } },
  });
  dispose = () => wrapper.unmount();
  const video = wrapper.get("video");
  const media = video.element;
  // jsdom 不解码视频，模拟媒体元数据及播放状态，保留组件自身的同步逻辑。
  let paused = true;
  Object.defineProperties(media, {
    duration: { value: 10 },
    paused: { get: () => paused },
    videoWidth: { value: 1280, configurable: true },
  });
  const play = vi.spyOn(media, "play").mockImplementation(async () => {
    paused = false;
  });
  const pause = vi.spyOn(media, "pause").mockImplementation(() => {
    paused = true;
  });
  const load = vi.spyOn(media, "load").mockImplementation(() => {});
  async function seek(seconds: number) {
    state.value.playheadSample = Math.round(seconds * sampleRate);
    await nextTick();
  }
  return { wrapper, file, video, media, transport, seek, play, pause, load, createObjectURL, revokeObjectURL };
}

describe("视频监听画面", () => {
  it("静音加载本地文件，画面就绪后按采样率同步暂停中的播放头", async () => {
    const { wrapper, file, video, media, seek, play, createObjectURL } = mountMonitor();
    expect(createObjectURL).toHaveBeenCalledWith(file);
    expect(media.getAttribute("src")).toBe("blob:preview.mp4");
    expect(media.muted).toBe(true);
    await seek(2.5);
    expect(media.currentTime).toBe(0);
    expect(wrapper.get("img").attributes("src")).toBe("poster.jpg");
    await video.trigger("loadeddata");
    expect(video.isVisible()).toBe(true);
    expect(wrapper.find("img").exists()).toBe(false);
    expect(media.currentTime).toBe(2.5);
    await seek(2.505);
    expect(media.currentTime).toBe(2.5);
    await seek(2.52);
    expect(media.currentTime).toBe(2.52);
    expect(play).not.toHaveBeenCalled();
  });

  it("播放中忽略微小漂移，跟随前跳、回跳并在片尾暂停", async () => {
    const { video, media, transport, seek, play, pause } = mountMonitor();
    await video.trigger("loadeddata");
    transport.value.playing = true;
    await nextTick();
    expect(play).toHaveBeenCalledTimes(1);
    expect(media.muted).toBe(true);
    await seek(0.1);
    expect(media.currentTime).toBe(0);
    await seek(0.13);
    expect(media.currentTime).toBe(0.13);
    await seek(8);
    expect(media.currentTime).toBe(8);
    await seek(1);
    expect(media.currentTime).toBe(1);
    expect(pause).not.toHaveBeenCalled();
    await seek(12);
    expect(media.currentTime).toBe(10);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("独立跟随倍速变化和暂停，不重复启动播放", async () => {
    const { video, media, transport, play, pause } = mountMonitor();
    transport.value = { playing: true, rate: 1.5 };
    await video.trigger("loadeddata");
    expect(media.playbackRate).toBe(1.5);
    transport.value.rate = 0.75;
    await nextTick();
    expect(media.playbackRate).toBe(0.75);
    expect(play).toHaveBeenCalledTimes(1);
    transport.value.playing = false;
    await nextTick();
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("初始回避黑场，跳转后预览真实画面，停止回零后恢复封面", async () => {
    const { wrapper, video, media, seek } = mountMonitor();
    await video.trigger("loadeddata");
    expect(video.isVisible()).toBe(false);
    expect(wrapper.get("img").isVisible()).toBe(true);
    await seek(3);
    expect(media.currentTime).toBe(3);
    expect(wrapper.find("img").exists()).toBe(false);
    expect(video.isVisible()).toBe(true);
    await seek(0);
    expect(media.currentTime).toBe(0);
    expect(wrapper.get("img").isVisible()).toBe(true);
  });

  it("预览解码失败后恢复封面并停止跟随播放头", async () => {
    const { wrapper, video, media, seek } = mountMonitor();
    await video.trigger("loadeddata");
    await seek(1);
    expect(media.style.display).not.toBe("none");
    await video.trigger("error");
    expect(media.style.display).toBe("none");
    expect(wrapper.get("img").attributes("src")).toBe("poster.jpg");
    await seek(4);
    expect(media.currentTime).toBe(1);
  });

  it("没有可解码画面和封面时显示文件类型", async () => {
    const { wrapper, video, media } = mountMonitor("");
    Object.defineProperty(media, "videoWidth", { value: 0 });
    await video.trigger("loadeddata");
    expect(video.isVisible()).toBe(false);
    expect(wrapper.get(".video-monitor__file").text()).toBe("MP4");
  });

  it.each([
    ["NotAllowedError", false],
    ["AbortError", true],
  ] as const)("播放请求遇到 %s 时正确选择画面或封面", async (name, visible) => {
    const { wrapper, video, transport, play } = mountMonitor();
    play.mockRejectedValueOnce(new DOMException("播放中断", name));
    transport.value.playing = true;
    await video.trigger("loadeddata");
    await flushPromises();
    expect(play).toHaveBeenCalledTimes(1);
    expect(video.isVisible()).toBe(visible);
    expect(wrapper.find("img").exists()).toBe(!visible);
    expect(transport.value.playing).toBe(true);
  });

  it("换片时释放旧地址，卸载时暂停、清空媒体源并释放新地址", async () => {
    const { wrapper, video, media, pause, load, revokeObjectURL } = mountMonitor();
    await video.trigger("loadeddata");
    await wrapper.setProps({ file: new File([], "next.mp4") });
    expect(revokeObjectURL.mock.calls).toEqual([["blob:preview.mp4"]]);
    expect(media.getAttribute("src")).toBe("blob:next.mp4");
    expect(video.isVisible()).toBe(false);
    expect(media.muted).toBe(true);
    pause.mockClear();
    load.mockClear();
    wrapper.unmount();
    dispose = undefined;
    expect(pause).toHaveBeenCalledTimes(1);
    expect(media.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL.mock.calls).toEqual([["blob:preview.mp4"], ["blob:next.mp4"]]);
  });
});
