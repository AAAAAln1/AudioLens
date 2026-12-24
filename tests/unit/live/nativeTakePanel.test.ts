// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openNativeTake, type NativeTakeView } from "../../../src/app/live/nativeTake";
import * as client from "../../../src/app/live/nativeClient";
import { nativeTakeText as t } from "../../../src/ui/i18n/catalog/nativeTake";
import NativeTakePanel from "../../../src/ui/live/NativeTakePanel.vue";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import ModeHost from "../../../src/ui/live/ModeHost.vue";

vi.mock("../../../src/app/live/nativeTake", () => ({ openNativeTake: vi.fn() }));
vi.mock("../../../src/app/live/nativeGate", () => ({ nativeAvailable: () => true }));
const importLiveFile = vi.hoisted(() => vi.fn());
vi.mock("../../../src/App.vue", () => ({
  default: {
    inject: ["openLive"],
    methods: { pause: vi.fn(), importLiveFile },
    template: '<button id="studio" @click="openLive()">Live</button>',
  },
}));
const picker = vi.fn();
const play = vi.fn();
const pause = vi.fn();
const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();
const files = [new File(["a"], "one.wav"), new File(["b"], "two.wav")];
const volumes = vi.fn<NativeTakeView["volumes"]>();
const view: NativeTakeView = {
  id: "take-01",
  status: "complete",
  volumes,
  tracks: Object.keys(t.tracks).map((id) => ({ id, frames: "9007199254740997", sampleRate: 48000, latencyFrames: 12 })),
};
const byId = (id: string) => `[data-testid="${id}"]`;
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("showDirectoryPicker", picker.mockResolvedValue({ name: view.id }));
  vi.stubGlobal(
    "Audio",
    class {
      play = play;
      pause = pause;
      removeAttribute = vi.fn();
    },
  );
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  createObjectURL.mockReturnValue("blob:take");
  play.mockResolvedValue(undefined);
  volumes.mockResolvedValue(files);
  vi.mocked(openNativeTake).mockResolvedValue(view);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function panel(confirmed = true) {
  const ui = mount(NativeTakePanel, { props: { confirmed, back: vi.fn() } });
  const click = async (id: string) => {
    await ui.get(byId(`native-${id}`)).trigger("click");
    await flushPromises();
  };
  return { ui, click };
}
it("只在点击后只读选取单个目录，区分所有轨道，未停流确认不试听或导入", async () => {
  const { ui, click } = panel(false);
  expect(picker).not.toHaveBeenCalled();
  await click("take-open");
  expect(picker).toHaveBeenCalledWith({ mode: "read" });
  expect(openNativeTake).toHaveBeenCalledWith({ name: view.id }, expect.any(AbortSignal));
  expect(ui.text()).toContain(t.complete);
  expect(ui.text()).toContain("9007199254740997");
  for (const [id, label] of Object.entries(t.tracks))
    expect(ui.get(byId(`native-track-${id}`)).text()).toContain(label);
  expect(volumes).not.toHaveBeenCalled();
  await click("track-aligned1");
  expect(volumes).toHaveBeenCalledWith("aligned1", expect.any(AbortSignal));
  expect(ui.get(byId("native-take-studio")).attributes("disabled")).toBeDefined();
  await click("take-play");
  expect(play).not.toHaveBeenCalled();
  await ui.setProps({ confirmed: true });
  expect(play).not.toHaveBeenCalled();
  await click("take-play");
  expect(play).toHaveBeenCalledOnce();
  await ui.get("select").setValue("1");
  expect(pause).toHaveBeenCalledOnce();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:take");
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  vi.useFakeTimers();
  await ui.get(byId("native-take-download")).trigger("click");
  expect(createObjectURL).toHaveBeenLastCalledWith(files[1]);
  expect(download.mock.instances[0]).toHaveProperty("download", "two.wav");
  vi.advanceTimersByTime(60000);
  expect(revokeObjectURL).toHaveBeenCalledTimes(2);
});
it("关闭、切轨、撤回确认及卸载均停止试听，失败不保留播放状态", async () => {
  const { ui, click } = panel();
  await click("take-open");
  await click("track-raw1");
  play.mockRejectedValueOnce(Error());
  await click("take-play");
  expect(ui.text()).toContain(t.failedPreview);
  await click("take-play");
  await click("track-voice");
  await click("take-play");
  await ui.setProps({ confirmed: false });
  await ui.setProps({ confirmed: true });
  await click("take-play");
  await click("take-close");
  await click("take-open");
  await click("track-mix");
  await click("take-play");
  ui.unmount();
  expect(pause).toHaveBeenCalledTimes(5);
  expect(revokeObjectURL).toHaveBeenCalledTimes(5);
});
it("对比只播放已确认的对齐片段，撤回许可和切轨会取消迟到的结果", async () => {
  const compare = vi.fn(async (signal: AbortSignal) => {
    signal.throwIfAborted();
    return files[0]!;
  });
  vi.mocked(openNativeTake).mockResolvedValueOnce({ ...view, compare });
  const { ui, click } = panel(false);
  await click("take-open");
  await click("compare");
  expect(compare).not.toHaveBeenCalled();
  await ui.setProps({ confirmed: true });
  await click("compare");
  expect(play).toHaveBeenCalledOnce();
  expect(createObjectURL).toHaveBeenCalledWith(files[0]);
  expect(ui.text()).toContain(t.before);
  const audio = play.mock.instances[0] as unknown as HTMLAudioElement;
  Object.assign(audio, { duration: 8.5, currentTime: 4.2 });
  audio.ontimeupdate?.(new Event("timeupdate"));
  await flushPromises();
  expect(ui.text()).toContain(t.gap);
  audio.currentTime = 4.6;
  audio.ontimeupdate?.(new Event("timeupdate"));
  await flushPromises();
  expect(ui.text()).toContain(t.after);
  await ui.setProps({ confirmed: false });
  expect(pause).toHaveBeenCalledOnce();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:take");
  await ui.setProps({ confirmed: true });
  let done!: (file: File) => void;
  compare.mockImplementationOnce(
    () =>
      new Promise<File>((resolve) => {
        done = resolve;
      }),
  );
  await click("compare");
  await click("track-mix");
  expect(compare.mock.calls[1]![0].aborted).toBe(true);
  done(files[0]!);
  await flushPromises();
  expect(play).toHaveBeenCalledOnce();
  expect(ui.get(byId("native-take-play")).attributes("disabled")).toBeUndefined();
});

it("不支持、拒绝、取消及核验失败分别提示，不误报成功", async () => {
  const { ui, click } = panel();
  for (const [name, text] of [
    ["NotAllowedError", t.denied],
    ["AbortError", t.cancelled],
  ] as const) {
    picker.mockRejectedValueOnce(new DOMException("", name));
    await click("take-open");
    expect(ui.text()).toContain(text);
  }
  expect(openNativeTake).not.toHaveBeenCalled();
  vi.mocked(openNativeTake).mockRejectedValueOnce(Error());
  await click("take-open");
  expect(ui.text()).toContain(t.invalid);
  expect(ui.text()).not.toContain(t.complete);
  vi.stubGlobal("showDirectoryPicker", undefined);
  expect(panel().ui.text()).toContain(t.unsupported);
});
it("标记未完成，切轨丢弃迟到结果，分卷失败不沿用旧文件", async () => {
  vi.mocked(openNativeTake).mockResolvedValueOnce({ ...view, status: "incomplete" });
  const { ui, click } = panel();
  await click("take-open");
  expect(ui.text()).toContain(t.incomplete);
  let resolve!: (data: File[]) => void;
  volumes.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await click("track-raw3");
  await click("track-mix");
  expect(volumes.mock.calls[0]![1].aborted).toBe(true);
  resolve([new File([], "stale.wav")]);
  await flushPromises();
  expect(ui.text()).not.toContain("stale.wav");
  volumes.mockRejectedValueOnce(Error());
  await click("track-voice");
  expect(ui.text()).toContain(t.invalid);
  expect(ui.find("select").exists()).toBe(false);
});
it("原生重新申请即停止试听，待确认录音不可离开，断开后重新确认", async () => {
  const local = client.nativeClient();
  vi.spyOn(client, "nativeClient").mockReturnValue(local);
  const ui = mount(NativeConsole, { global: { stubs: { DawnScene: true } } });
  const button = (id: string) => ui.get(byId(id));
  await button("mode-native").trigger("click");
  await button("native-take-confirm").setValue(true);
  await button("native-take-open").trigger("click");
  await flushPromises();
  await button("native-track-mix").trigger("click");
  await flushPromises();
  await button("native-take-play").trigger("click");
  local.status.value = "waiting";
  expect(pause).toHaveBeenCalledOnce();
  local.status.value = "authorized";
  local.recordPending.value = { operation: "startRecording", challenge: "code" };
  await flushPromises();
  expect(button("live-back").attributes("disabled")).toBeDefined();
  expect(ui.find(byId("native-take")).exists()).toBe(false);
  local.close();
  await flushPromises();
  expect(button("live-back").attributes("disabled")).toBeDefined();
  await button("native-take-confirm").setValue(true);
  expect(button("live-back").attributes("disabled")).toBeUndefined();
});
it("经现有 Studio 交接所选卷，取消与异常保留选择，确认后才切换", async () => {
  const host = mount(ModeHost, { global: { stubs: { DawnScene: true } } });
  await host.get("#studio").trigger("click");
  await vi.waitFor(() => expect(host.find(byId("mode-native")).exists()).toBe(true));
  const click = async (id: string) => {
    await host.get(byId(id)).trigger("click");
    await flushPromises();
  };
  await click("mode-native");
  await host.get(byId("native-take-confirm")).setValue(true);
  await click("native-take-open");
  await click("native-track-voice");
  await host.get("select").setValue("1");
  await click("native-take-play");
  let cancel!: (result: boolean) => void;
  importLiveFile.mockImplementationOnce(
    () =>
      new Promise((done) => {
        cancel = done;
      }),
  );
  await click("native-take-studio");
  expect(importLiveFile).toHaveBeenCalledWith(files[1]);
  expect(pause).toHaveBeenCalledOnce();
  for (const id of ["live-back", "native-authorize", "native-take-close", "native-take-play"])
    expect(host.get(byId(id)).attributes("disabled")).toBeDefined();
  cancel(false);
  await flushPromises();
  expect(host.get("select").element.value).toBe("1");
  importLiveFile.mockRejectedValueOnce(Error());
  await click("native-take-studio");
  expect(host.text()).toContain(t.failedImport);
  importLiveFile.mockResolvedValueOnce(true);
  await click("native-take-studio");
  expect(importLiveFile).toHaveBeenLastCalledWith(files[1]);
  expect(host.findComponent(NativeConsole).exists()).toBe(false);
});
