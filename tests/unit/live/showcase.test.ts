// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://demo.traesite.cn/"}
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { quickAvailable } from "../../../src/app/live/nativeQuick";
import { validSnapshot } from "../../../src/app/live/nativeProtocol";
import {
  WEB_INPUT_ID,
  WEB_OUTPUT_ID,
  webPreviewAvailable,
  webPreviewCaps,
  webPreviewDevices,
} from "../../../src/app/live/webPreview";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import { LiveSession, resetSessions, sessions } from "./fakeWebSession";

vi.mock("../../../src/app/live/session", async () => {
  const fake = await import("./fakeWebSession");
  return { LiveSession: fake.LiveSession };
});

beforeEach(() => resetSessions());
afterEach(() => {
  vi.restoreAllMocks();
});

describe("公开站点网页体验版实时调音台", () => {
  it("公开域名启用网页体验版，端点与能力符合协议格式", () => {
    expect(webPreviewAvailable()).toBe(true);
    expect(quickAvailable()).toBe(true);
    const devices = webPreviewDevices();
    expect(devices.map((d) => d.id)).toEqual([WEB_INPUT_ID, WEB_OUTPUT_ID]);
    expect(devices.every((d) => /^[0-9a-f]{64}$/.test(d.id))).toBe(true);
    expect(WEB_INPUT_ID).not.toBe(WEB_OUTPUT_ID);
    expect(Object.keys(webPreviewCaps()).length).toBeGreaterThan(0);
  });

  it("自动载入 Melodic Dubstep 模拟系统音源并输出真实引擎快照", async () => {
    const client = nativeClient();
    await flushPromises();
    const session = sessions[0]!;
    expect(session.loaded).toEqual(["demo"]);
    expect(session.listening).toBe(1);
    expect(client.status.value).toBe("authorized");
    expect(client.editable.value).toBe(true);
    const snapshot = client.snapshot.value!;
    expect(validSnapshot(snapshot, snapshot.sessionId)).toBe(true);
    expect(snapshot).toMatchObject({
      mode: "loopback",
      inputId: WEB_INPUT_ID,
      outputId: WEB_OUTPUT_ID,
      takeover: true,
      state: "running",
    });
    expect(client.web?.source).toBe("Melodic Dubstep.mp3");
    expect(client.web?.playing.value).toBe(true);

    await client.edit({ speech: 3 });
    expect(session.params.speech).toBe(3);
    expect(client.snapshot.value?.params.speech).toBe(3);
    expect(client.snapshot.value?.revision).toBe(1);
    expect(client.lastReceipt.value?.effectiveValues.speech).toBe(3);
    expect(client.pending.value).toBe("");

    await client.emergency();
    expect(client.snapshot.value?.emergency).toBe(true);
    expect(client.editable.value).toBe(false);
    await client.emergency();
    expect(client.snapshot.value?.emergency).toBe(false);
    expect(client.editable.value).toBe(true);

    client.close();
    expect(session.state).toBe("idle");
    expect(client.snapshot.value).toBeUndefined();
  });

  it("参数事务在途时不提前发布新修订，回执与快照同时更新", async () => {
    const client = nativeClient();
    await flushPromises();
    const pending = client.edit({ speech: 2 });
    // 引擎已先推进修订号，但回执尚未返回；此时不能把手势可见的快照改成新修订。
    expect(client.snapshot.value?.revision).toBe(0);
    expect(client.snapshot.value?.params.speech).toBe(0);
    expect(client.lastReceipt.value).toBeUndefined();
    await pending;
    expect(client.snapshot.value?.revision).toBe(1);
    expect(client.lastReceipt.value?.revision).toBe(1);
    expect(client.snapshot.value?.params.speech).toBe(2);
    expect(client.pending.value).toBe("");
    client.close();
  });

  it("L01 网页体验助手沿正在播放的通道试调，调前可再次切回，离开前还原", async () => {
    const wrapper = mount(NativeConsole, { attachTo: document.body });
    try {
      await flushPromises();
      const session = sessions[0]!;
      const assistant = wrapper.get('[data-testid="native-assistant"]');
      const input = assistant.get("textarea");
      const click = async (label: string) => {
        const button = assistant.findAll("button").find((item) => item.text() === label);
        expect(button, assistant.text()).toBeDefined();
        await button!.trigger("click");
        await flushPromises();
      };
      const params = { ...session.params };
      await input.setValue("人声提高 1 dB");
      await input.trigger("keydown", { key: "Enter" });
      expect(session.params).toEqual(params);
      await click("直接试调");
      expect(session.params).toEqual({ ...params, speech: 1 });
      await click("调前");
      expect(session.params).toEqual(params);
      await click("试听");
      expect(session.params.speech).toBe(1);
      expect(session.listening).toBe(1);
      await wrapper.get('[data-testid="live-back"]').trigger("click");
      await flushPromises();
      expect(session.params).toEqual(params);
      expect(wrapper.emitted("back")).toHaveLength(1);
    } finally {
      wrapper.unmount();
    }
  });

  it("引擎载入失败时提示原因并支持重新载入", async () => {
    LiveSession.failLoad = true;
    const client = nativeClient();
    await flushPromises();
    expect(client.status.value).toBe("idle");
    expect(client.snapshot.value).toBeUndefined();
    expect(client.error.value).toBe("UNSUPPORTED");

    LiveSession.failLoad = false;
    await client.authorize();
    await flushPromises();
    expect(sessions).toHaveLength(2);
    expect(client.snapshot.value?.state).toBe("running");
    expect(client.error.value).toBe("");
    client.close();
  });

  it("公开站点用优化后的本机版调音台界面渲染网页体验版", async () => {
    const wrapper = mount(NativeConsole, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('[data-testid="native-console"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="native-showcase-note"]').text()).toContain("网页体验版");
    expect(wrapper.find('[data-testid="web-source"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="system-equalizer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="native-presets"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="native-advanced"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="computer-playback"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="system-stop"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="system-status"]').text()).toContain("模拟系统音源");
    const back = wrapper.find('[data-testid="live-back"]');
    expect(back.attributes("disabled")).toBeUndefined();
    await back.trigger("click");
    expect(wrapper.emitted("back")).toBeTruthy();
    wrapper.unmount();
    expect(sessions[0]!.state).toBe("idle");
  });
});
