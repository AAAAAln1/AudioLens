// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "../../../src/app/live/session";
import { renderTake } from "../../../src/app/live/replay";
import { createTake } from "../../../src/core/live/segments";
import { defaults } from "../../../src/core/live/parameters";
import { liveText as l } from "../../../src/ui/i18n/catalog/live";
import LiveConsole from "../../../src/ui/live/LiveConsole.vue";
import ModeHost from "../../../src/ui/live/ModeHost.vue";
import { installCanvasMock } from "../ui/canvas-mock";

vi.mock("../../../src/app/live/replay", () => ({ renderTake: vi.fn() }));
enableAutoUnmount(afterEach);
const wav = (name: string) => new File([name], `${name}.wav`, { type: "audio/wav" });
const send = '[data-testid="live-studio"]';
const track = `select[aria-label="${l.track}"]`;
const volume = `select[aria-label="${l.selectVolume}"]`;
const take = createTake(
  "take-abc",
  48000,
  1,
  1,
  Array.from({ length: 4 }, () => defaults()),
);
take.status = "complete";
take.frames = "64";
const original = JSON.stringify(take);

async function click(wrapper: Pick<VueWrapper, "findAll">, text: string) {
  const button = wrapper.findAll("button").find((b) => b.text().includes(text));
  if (!button) throw Error(text);
  await button.trigger("click");
  await flushPromises();
}

async function openTake(wrapper: Pick<VueWrapper, "findAll">) {
  await click(wrapper, l.inspect);
  await click(wrapper, `${l.open} abc`);
}

async function setup() {
  const back = vi.fn<(file?: File) => Promise<void>>().mockResolvedValue(undefined);
  const wrapper = mount(LiveConsole, { props: { visible: true, back } });
  await openTake(wrapper);
  return { wrapper, back };
}

beforeEach(() => {
  vi.stubGlobal("AudioContext", class {});
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.spyOn(LiveSession.prototype, "list").mockResolvedValue({ takes: [take], damaged: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(JSON.stringify(take)).toBe(original);
});

describe("Live 交接工作室", () => {
  it.each([0, 4, 5])("分轨 %i 等待异步拒绝，禁止重复提交并支持重试", async (tap) => {
    const file = wav(`track-${tap}`);
    const files = vi.spyOn(LiveSession.prototype, "files").mockResolvedValue([file]);
    const { wrapper, back } = await setup();
    let reject!: (error: Error) => void;
    back.mockImplementationOnce(() => new Promise<void>((_, fail) => (reject = fail)));
    await wrapper.get(track).setValue(String(tap));
    await wrapper.get(send).trigger("click");
    await flushPromises();
    expect(files).toHaveBeenCalledWith(tap);
    expect(back.mock.calls[0]?.[0]).toBe(file);
    expect(wrapper.get(track).attributes("disabled")).toBeDefined();
    await wrapper.get(send).trigger("click");
    expect(back).toHaveBeenCalledTimes(1);
    reject(Error("解码失败"));
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("解码失败");
    await wrapper.get(send).trigger("click");
    await flushPromises();
    expect(back).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it("分卷显式选择，失败保留卷号，切轨清除旧选择", async () => {
    const parts = [wav("raw-001"), wav("raw-002")];
    vi.spyOn(LiveSession.prototype, "files").mockResolvedValue(parts);
    const { wrapper, back } = await setup();
    await wrapper.get(track).setValue("0");
    await click(wrapper, l.transfer);
    expect(back).not.toHaveBeenCalled();
    await wrapper.get(volume).setValue("1");
    back.mockRejectedValueOnce(Error("读取失败"));
    await click(wrapper, l.transfer);
    expect(back.mock.calls[0]?.[0]).toBe(parts[1]);
    expect(wrapper.get('[role="alert"]').text()).toContain("读取失败");
    expect(wrapper.get<HTMLSelectElement>(volume).element.selectedIndex).toBe(1);
    await wrapper.get(track).setValue("4");
    expect(wrapper.find(volume).exists()).toBe(false);
  });

  it("重渲染只送所选结果，失败保留结果，离开后清除", async () => {
    const files = vi.spyOn(LiveSession.prototype, "files");
    const parts = [wav("render-001"), wav("render-002")];
    vi.mocked(renderTake).mockResolvedValueOnce(parts);
    const { wrapper, back } = await setup();
    await click(wrapper, l.render);
    await wrapper.get(volume).setValue("1");
    back.mockRejectedValueOnce(Error("导入失败"));
    await click(wrapper, l.editRendered);
    expect(back.mock.calls[0]?.[0]).toBe(parts[1]);
    expect(files).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toContain("导入失败");
    expect(wrapper.text()).toContain(l.editRendered);
    await wrapper.setProps({ visible: false });
    expect(wrapper.text()).not.toContain(l.editRendered);
  });

  it("页面离开后迟到的分轨读取不再弹窗或交接", async () => {
    let finish!: (files: File[]) => void;
    vi.spyOn(LiveSession.prototype, "files").mockReturnValue(new Promise<File[]>((resolve) => (finish = resolve)));
    const { wrapper, back } = await setup();
    await wrapper.get(send).trigger("click");
    window.dispatchEvent(new Event("pagehide"));
    finish([wav("late")]);
    await flushPromises();
    expect(window.confirm).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
  });

  it("取消不关闭音源，关闭失败不切屏", async () => {
    vi.spyOn(LiveSession.prototype, "files").mockResolvedValue([wav("mix")]);
    const close = vi.spyOn(LiveSession.prototype, "close");
    const { wrapper, back } = await setup();
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await click(wrapper, l.transfer);
    expect(close).not.toHaveBeenCalled();
    close.mockRejectedValueOnce(Error("释放失败"));
    await click(wrapper, l.transfer);
    expect(wrapper.get('[role="alert"]').text()).toContain("释放失败");
    expect(back).not.toHaveBeenCalled();
  });

  it("导入 WAV 成功切屏，再次送入时取消替换保留工作室原文件", async () => {
    const canvas = installCanvasMock();
    try {
      const bytes = readFileSync("tests/fixtures/input/voice.wav");
      const file = new File([new Uint8Array(bytes)], "first.wav", { type: "audio/wav" });
      vi.spyOn(LiveSession.prototype, "files")
        .mockResolvedValueOnce([file])
        .mockResolvedValueOnce([wav("second")]);
      const host = mount(ModeHost, { attachTo: document.body });
      await host.get('[data-testid="open-live"]').trigger("click");
      await vi.waitFor(() => expect(host.findComponent(LiveConsole).exists()).toBe(true));
      const live = host.getComponent(LiveConsole);
      await openTake(live);
      await click(live, l.transfer);
      await vi.waitFor(() => expect(live.props("visible")).toBe(false), { timeout: 5000 });
      expect(host.text()).toContain(file.name);
      await host.get('[data-testid="open-live"]').trigger("click");
      await click(live, l.transfer);
      const cancel = document.querySelector<HTMLButtonElement>('[data-testid="session-cancel"]');
      expect(cancel).not.toBeNull();
      cancel!.click();
      await flushPromises();
      expect(live.props("visible")).toBe(true);
      expect(live.find('[role="alert"]').exists()).toBe(false);
      expect(host.text()).toContain(file.name);
    } finally {
      canvas.restore();
    }
  });

  it("真实 Studio 捕获空文件错误后仍留在 Live，普通返回恢复 Studio", async () => {
    const canvas = installCanvasMock();
    try {
      vi.spyOn(LiveSession.prototype, "files").mockResolvedValue([new File([], "empty.wav")]);
      const host = mount(ModeHost, { attachTo: document.body });
      await host.get('[data-testid="open-live"]').trigger("click");
      await vi.waitFor(() => expect(host.findComponent(LiveConsole).exists()).toBe(true));
      const live = host.getComponent(LiveConsole);
      await openTake(live);
      await click(live, l.transfer);
      await vi.waitFor(() => expect(live.find('[role="alert"]').exists()).toBe(true));
      expect(live.get('[role="alert"]').text()).toContain(l.handoffFailed);
      expect(live.props("visible")).toBe(true);
      await live.get('[data-testid="live-back"]').trigger("click");
      await flushPromises();
      expect(live.props("visible")).toBe(false);
    } finally {
      canvas.restore();
    }
  });
});
