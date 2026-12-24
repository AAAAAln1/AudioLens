// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import { LiveSession } from "../../../src/app/live/session";
import LiveConsole from "../../../src/ui/live/LiveConsole.vue";
import OutputDiagnostics from "../../../src/ui/live/OutputDiagnostics.vue";
import { diagnosticPreview, type DiagnosticInput } from "../../../src/core/live/diagnostics";

it("W 重查重新读取非响应式播放器，未测电平保持未知，不触发设备或网络操作", async () => {
  vi.stubGlobal("AudioContext", class {});
  const media = new Audio();
  let paused = true;
  Object.defineProperty(media, "paused", { get: () => paused });
  vi.spyOn(LiveSession.prototype, "current", "get").mockReturnValue({ media } as NonNullable<LiveSession["current"]>);
  const devices = vi.spyOn(LiveSession.prototype, "listDevices").mockResolvedValue([
    { kind: "audiooutput", id: "secret-output", label: "耳机" },
    { kind: "audioinput", id: "secret-input", label: "话筒" },
  ]);
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("unexpected"));
  const open = vi.spyOn(LiveSession.prototype, "open");
  const ui = mount(LiveConsole, { props: { visible: true, back: async () => {} } });
  try {
    await ui.get('[data-testid="live-devices"] summary').trigger("click");
    await ui.get('[data-testid="live-diagnostics"]').trigger("click");
    const panel = ui.get('[data-testid="output-diagnostics"]');
    expect(panel.attributes("data-surface")).toBe("W");
    expect(panel.get('[data-hop="source"]').attributes("data-reason")).toBe("PAUSED");
    expect(ui.text()).not.toContain("secret-");
    expect(ui.text()).toMatch(/话筒 #[0-9a-f]{8}/);
    paused = false;
    await panel.get('[data-testid="diagnostics-recheck"]').trigger("click");
    expect(panel.get('[data-hop="source"]').attributes("data-state")).toBe("ok");
    expect(panel.text()).toContain("重查前首项");
    for (const hop of ["route", "before", "after", "endpoint"]) {
      expect(panel.get(`[data-hop="${hop}"]`).attributes("data-state")).toBe("unknown");
    }
    await ui.get('[data-testid="emergency"]').trigger("click");
    expect(panel.get('[role="status"]').text()).toContain("紧急静音");
    expect(devices).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("仅发重查请求，收到更新的输入才展示复测结果，预览不包含原始标识", async () => {
  const input: DiagnosticInput = {
    surface: "W",
    observedAt: 20,
    paused: true,
    busMuted: true,
    pageSink: { actual: "secret" },
  };
  const wrapper = mount(OutputDiagnostics, { props: { input } });
  expect(wrapper.findAll("details[data-state]")).toHaveLength(6);
  expect(wrapper.get('[role="status"]').text()).toContain("播放器已暂停");
  expect(wrapper.text()).toContain("目标总线静音");
  expect(wrapper.find("pre").exists()).toBe(false);
  const [refresh, preview] = wrapper.findAll("button");
  await preview!.trigger("click");
  expect(wrapper.get("pre").text()).toBe(diagnosticPreview(input));
  expect(wrapper.html()).not.toContain("secret");
  expect(wrapper.find("a").exists()).toBe(false);
  await refresh!.trigger("click");
  expect(wrapper.emitted("recheck")).toEqual([[]]);
  expect(wrapper.find("pre").exists()).toBe(false);
  await wrapper.setProps({ input: { ...input } });
  expect(wrapper.text()).toContain("等待新快照");
  await wrapper.setProps({ input: { ...input, observedAt: 21, paused: false } });
  expect(wrapper.text()).not.toContain("等待新快照");
  expect(wrapper.get('[role="status"] strong').text()).toContain("目标总线静音");
  expect(wrapper.text()).toContain("重查前首项");
  await wrapper.setProps({ input: { ...input, observedAt: 22, paused: false, busMuted: false } });
  expect(wrapper.text()).toContain("未发现已证实的阻断");
  wrapper.unmount();
});
