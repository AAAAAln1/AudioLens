// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import { defaults } from "../../../src/core/live/parameters";
import { validRoute, matchesRoute, validSystem, type NativeRoute } from "../../../src/app/live/nativeSources";
import type { NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { computerText as t } from "../../../src/ui/i18n/catalog/computerPlayback";

const cable = "a".repeat(64),
  phones = "b".repeat(64);
const route = {
  kind: "loopback",
  inputId: cable,
  outputId: phones,
  micId: null,
  micGainDb: 0,
  takeover: true,
} as const;
const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };
const tags = ["audiolens-native", "audiolens-quick"].map((name) =>
  Object.assign(document.createElement("meta"), { name, content: "1" }),
);
const response = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const session = { sessionId: "trial", token: "fixture", expiresIn: 300 };
const initial: NativeSnapshot = {
  mode: "loopback",
  inputId: cable,
  outputId: phones,
  micId: null,
  micGainDb: 0,
  takeover: true,
  outputSuppressed: false,
  sessionId: session.sessionId,
  epoch: 12,
  revision: 0,
  sequence: 1,
  inputRate: 48000,
  inputChannels: 2,
  inputPeriodFrames: 480,
  state: "running",
  recording: "off",
  recordingVersion: 0,
  recordingInfo: null,
  canRecord: false,
  recordFreeBytes: null,
  emergency: false,
  channelId: "main",
  frame: "480",
  callbacks: 1,
  periodFrames: 480,
  bufferFrames: 960,
  rate: 48000,
  levels: null,
  params: defaults(),
};
let dispose: (() => void) | undefined;
beforeEach(() => {
  document.head.append(...tags);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  tags.forEach((tag) => tag.remove());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});
async function panel(
  options: {
    declined?: boolean;
    stale?: boolean;
    snapshot?: NativeSnapshot;
    failedStop?: boolean;
    noCable?: boolean;
  } = {},
) {
  const authorize = vi.fn(),
    stop = vi.fn();
  let reads = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/live/v1", "");
    if (path === "/sources") {
      const changed = options.stale && ++reads > 1;
      if (options.noCable) return response([]);
      return response([
        {
          id: cable,
          kind: "audiooutput",
          label: "CABLE Input (VB-Audio Virtual Cable)",
          roles: changed ? ["console"] : [],
          probe,
        },
        {
          id: phones,
          kind: "audiooutput",
          label: "有线耳机",
          roles: changed ? ["communications", "multimedia"] : ["communications", "multimedia", "console"],
          probe,
        },
      ]);
    }
    if (path === "/authorize") {
      authorize(JSON.parse(String(init.body)));
      return options.declined ? response({ reasonCode: "PERMISSION_DENIED" }, 403) : response(session);
    }
    if (path === "/devices") return response([]);
    if (path === "/sessions/trial") return response(options.snapshot ?? initial);
    if (path === "/stop") {
      stop(JSON.parse(String(init.body)));
      return options.failedStop ? response({ reasonCode: "INCOMPLETE_SESSION" }, 409) : response({ state: "idle" });
    }
    if (["/capabilities", "/disconnect"].includes(path)) return response({});
    throw Error(path);
  });
  const ui = mount(NativeConsole, { attachTo: document.body });
  dispose = () => ui.unmount();
  await flushPromises();
  await flushPromises();
  const item = (id: string) => ui.get(`[data-testid="${id}"]`);
  const has = (id: string) => ui.find(`[data-testid="${id}"]`).exists();
  const click = async (id: string) => {
    await item(id).trigger("click");
    await flushPromises();
  };
  return { ui, authorize, stop, click, item, has };
}

it("进入实时调音台后自动选择当前耳机与 CABLE Input，无需点击即发起接管", async () => {
  const { authorize, item, has } = await panel();
  expect(authorize).toHaveBeenCalledOnce();
  expect(authorize).toHaveBeenCalledWith({ challenge: expect.stringMatching(/^[A-F0-9]{8}$/), route });
  expect(has("computer-managed")).toBe(true);
  expect(item("computer-managed").text()).toContain(t.temporary);
  expect(item("system-stop").text()).toBe(t.return);
  expect(localStorage.getItem("audiolens.live.playback.v1")).toBeNull();
});

it("没有 CABLE Input 时保留设置入口与安装引导，不自动发起授权", async () => {
  const { item, click, authorize } = await panel({ noCable: true });
  const card = item("computer-playback");
  await click("computer-setup");
  expect(card.get<HTMLDetailsElement>("details").element.open).toBe(true);
  expect(document.activeElement).toBe(card.get("summary").element);
  expect(authorize).not.toHaveBeenCalled();
});

it("接管运行时保留顶栏停止入口，按需展开恢复说明", async () => {
  const { item } = await panel();
  const details = item("computer-managed");
  expect((details.element as HTMLDetailsElement).open).toBe(false);
  expect(item("system-stop").text()).toBe(t.return);
  expect(details.get("summary").text()).toContain(t.restoreDetails);
  await details.get("summary").trigger("click");
  expect((details.element as HTMLDetailsElement).open).toBe(true);
  expect(item("computer-restore").text()).toBe(t.return);
});

it.each(["system-stop", "computer-restore"])("自动接管只请求一次，%s 直接请求原会话归还", async (id) => {
  const { ui, authorize, stop, click, item } = await panel();
  expect(authorize).toHaveBeenCalledOnce();
  if (id === "computer-restore") await item("computer-managed").get("summary").trigger("click");
  await click(id);
  expect(stop).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledWith({ sessionId: "trial", epoch: 12 });
  expect(ui.find('[data-testid="computer-managed"]').exists()).toBe(false);
  expect(ui.find('[data-testid="computer-recovery"]').exists()).toBe(false);
  expect(authorize).toHaveBeenCalledOnce();
});
it("系统拒绝自动接管后不写手动方案，不展示已接通", async () => {
  const { ui, authorize, stop } = await panel({ declined: true });
  expect(authorize).toHaveBeenCalledOnce();
  expect(ui.text()).not.toContain(t.running);
  expect(ui.find('[data-testid="computer-managed"]').exists()).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(localStorage.getItem("audiolens.live.playback.v1")).toBeNull();
});
it("启动核对时默认设备变化则不发出自动接管授权", async () => {
  const { authorize } = await panel({ stale: true });
  expect(authorize).not.toHaveBeenCalled();
});
it("停止未收到恢复证据，提示手动核对并保留系统设置入口", async () => {
  const { click, item } = await panel({ failedStop: true });
  await click("system-stop");
  expect(item("computer-recovery").text()).toContain(t.recovery);
  expect(item("computer-recovery").get("a").attributes("href")).toBe("ms-settings:sound");
});
it("紧急静音下拒绝解除不会发出停止请求", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { click, stop, item } = await panel({ snapshot: { ...initial, emergency: true } });
  expect((item("computer-managed").element as HTMLDetailsElement).open).toBe(true);
  await click("computer-restore");
  expect(confirm).toHaveBeenCalledWith(t.releaseMute);
  expect(stop).not.toHaveBeenCalled();
});
it("不能混用手动与接管回执，禁止带麦、静默及伪接管请求", () => {
  const plain: NativeSnapshot = { ...initial };
  delete plain.takeover;
  expect(matchesRoute(plain, route)).toBe(false);
  expect(matchesRoute(initial, { kind: "loopback", inputId: cable, outputId: phones, micId: null, micGainDb: 0 })).toBe(
    false,
  );
  for (const patch of [
    { micId: "e".repeat(64) },
    { outputId: null },
    { takeover: false },
    { takeover: 1 },
    { extra: true },
  ]) {
    expect(validRoute({ ...route, ...patch } as NativeRoute)).toBe(false);
  }
  expect(validSystem({ ...initial, micId: "c".repeat(64) })).toBe(false);
  expect(validSystem({ ...initial, outputSuppressed: true, outputId: cable })).toBe(false);
});
