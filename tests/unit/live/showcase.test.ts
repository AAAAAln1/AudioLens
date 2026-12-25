// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://demo.traesite.cn/"}
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { quickAvailable } from "../../../src/app/live/nativeQuick";
import { snapshotObservedAt, validSnapshot } from "../../../src/app/live/nativeProtocol";
import { showcaseAvailable, showcaseCaps, showcaseDevices, showcaseSnapshot } from "../../../src/app/live/showcase";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("公开站点本机版界面展示", () => {
  it("公开域名启用展示模式，演示数据通过协议校验", () => {
    expect(showcaseAvailable()).toBe(true);
    expect(quickAvailable()).toBe(true);
    const snapshot = showcaseSnapshot();
    expect(validSnapshot(snapshot, snapshot.sessionId)).toBe(true);
    expect(snapshotObservedAt(snapshot)).toBeTypeOf("number");
    expect(showcaseDevices()).toHaveLength(3);
    expect(Object.keys(showcaseCaps()).length).toBeGreaterThan(0);
  });

  it("演示客户端初始为授权运行态，参数调整在本地回显", async () => {
    const client = nativeClient();
    expect(client.status.value).toBe("authorized");
    expect(client.snapshot.value?.mode).toBe("loopback");
    await client.edit({ speech: 1.5 });
    expect(client.snapshot.value?.params.speech).toBe(1.5);
    expect(client.lastReceipt.value?.effectiveValues.speech).toBe(1.5);
    client.close();
  });

  it("公开站点渲染本机版调音台界面并标注为演示预览", async () => {
    const wrapper = mount(NativeConsole, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="native-console"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="native-showcase-note"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("本机版界面预览");
    expect(wrapper.find('[data-testid="system-status"]').text()).toContain("已接通");
    const back = wrapper.find('[data-testid="live-back"]');
    expect(back.attributes("disabled")).toBeUndefined();
    await back.trigger("click");
    expect(wrapper.emitted("back")).toBeTruthy();
    wrapper.unmount();
  });
});
