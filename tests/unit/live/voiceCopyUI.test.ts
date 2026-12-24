// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import VoiceCopy from "../../../src/ui/live/VoiceCopy.vue";
import type { VoiceOptions } from "../../../src/core/live/voiceCopy";

enableAutoUnmount(afterEach);
afterEach(() => vi.unstubAllGlobals());
function panel() {
  const createObjectURL = vi.fn(() => "blob:local");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const a = new File(["test"], "take-a1-001.wav"),
    b = new File(["test2"], "take-a1-002.wav");
  const transfer = vi.fn(async () => {});
  const render = vi.fn(async (_p: VoiceOptions, signal: AbortSignal) => (signal.aborted ? [] : [a, b]));
  const wrapper = mount(VoiceCopy, {
    props: { rate: 48000, frames: 96000, visible: true, disabled: false, muted: false, render, transfer },
  });
  const field = (key: string) => wrapper.get(`[data-testid="voice-${key}"]`);
  return { wrapper, field, render, transfer, createObjectURL, revokeObjectURL, b };
}

it("窗口关闭和取消后均忽略迟到结果，失败允许重试", async () => {
  const { wrapper, field, render, createObjectURL } = panel();
  let finish!: (v: File[]) => void;
  render.mockImplementationOnce(
    () =>
      new Promise<File[]>((resolve) => {
        finish = resolve;
      }),
  );
  await field("render").trigger("click");
  await field("cancel").trigger("click");
  expect(render.mock.calls[0]?.[1].aborted).toBe(true);
  finish([new File(["late"], "late.wav")]);
  await flushPromises();
  expect(createObjectURL).not.toHaveBeenCalled();
  render.mockRejectedValueOnce(Error("DEVICE_LOST"));
  await field("render").trigger("click");
  await flushPromises();
  expect(wrapper.get("[role=alert]").text()).toContain("重试");
  await field("render").trigger("click");
  await flushPromises();
  expect(wrapper.find("audio").exists()).toBe(true);
  await wrapper.setProps({ visible: false });
  expect(wrapper.find("audio").exists()).toBe(false);
});

it("只试听当前分卷，紧急静音释放音频，修改参数使旧副本失效", async () => {
  const { wrapper, field, render, transfer, revokeObjectURL, b } = panel();
  expect(field("delay").text()).toContain("2080");
  await field("preset").setValue("robot");
  expect(field("delay").text()).toContain("32");
  await field("hz").setValue("55");
  await field("render").trigger("click");
  await flushPromises();
  expect(render.mock.calls[0]?.[0]).toMatchObject({ preset: "robot", hz: 55 });
  expect(wrapper.get("audio").attributes("autoplay")).toBeUndefined();
  await wrapper.get('select[aria-label="副本分卷"]').setValue("1");
  await field("studio").trigger("click");
  expect(transfer).toHaveBeenCalledWith(b);
  await wrapper.setProps({ muted: true });
  expect(revokeObjectURL).toHaveBeenCalled();
  expect(wrapper.find("audio").exists()).toBe(false);
  await field("wet").setValue("30");
  expect(wrapper.find('[data-testid="voice-save"]').exists()).toBe(false);
});
