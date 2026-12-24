// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inspectPlayback,
  inventory,
  readPlayback,
  savePlayback,
  type PlaybackPlan,
} from "../../../src/app/live/computerPlayback";
import type { NativeDevice } from "../../../src/app/live/nativeSources";
import { computerText as t } from "../../../src/ui/i18n/catalog/computerPlayback";
import ComputerPlayback from "../../../src/ui/live/ComputerPlayback.vue";

type Panel = ReturnType<typeof mount>;
const mounted: Panel[] = [];
function track(ui: Panel) {
  mounted.push(ui);
  return ui;
}
function close(ui: Panel) {
  const index = mounted.indexOf(ui);
  if (index >= 0) mounted.splice(index, 1);
  ui.unmount();
}
const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };
const allRoles = ["multimedia", "console", "communications"];
const hexId = (char: string) => char.repeat(64);
const output = (id: string, label: string, roles: string[], extra: Partial<NativeDevice> = {}): NativeDevice => ({
  id,
  kind: "audiooutput",
  label,
  roles,
  probe,
  ...extra,
});
const headphones = output(hexId("a"), "有线耳机", ["console", "communications"]);
const speakers = output(hexId("b"), "桌面音箱", ["multimedia"]);
const cableNamed = output(hexId("c"), "CABLE Input (VB-Audio Virtual Cable)", []);
const cableBare = output(hexId("d"), "CABLE Input", []);
const savedPlan: PlaybackPlan = {
  original: { multimedia: speakers.id, console: headphones.id, communications: headphones.id },
  source: cableBare.id,
  destination: headphones.id,
};
const switched = [
  { ...headphones, roles: ["communications"] },
  { ...speakers, roles: [] },
  { ...cableBare, roles: ["multimedia", "console"] },
];
const step = (ui: Panel) => ui.get('[data-testid="computer-steps"] [aria-current="step"]');
function button(ui: Panel, text: string) {
  const found = ui.findAll("button").find((item) => item.text() === text);
  if (!found) throw Error(`未找到按钮：${text}`);
  return found;
}
function open(
  devices: NativeDevice[],
  options: { busy?: boolean; active?: boolean; muted?: boolean; autoStart?: boolean } = {},
) {
  const refresh = vi.fn(async () => {});
  const ui = track(
    mount(ComputerPlayback, {
      props: {
        devices,
        busy: options.busy ?? false,
        active: options.active ?? false,
        muted: options.muted ?? false,
        refresh,
        autoStart: options.autoStart ?? false,
      },
    }),
  );
  return { ui, refresh };
}
beforeEach(() => localStorage.clear());
afterEach(() => {
  while (mounted.length) close(mounted[mounted.length - 1]!);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("inventory 与 inspectPlayback", () => {
  it("识别带或不带后缀的 CABLE Input，不误判输入设备、不可用端点或其他虚拟声卡", () => {
    const devices: NativeDevice[] = [
      headphones,
      speakers,
      cableNamed,
      output(hexId("d"), "CABLE Input", []),
      output(hexId("e"), "CABLE Input", [], { probe: { ...probe, supported: false } }),
      output(hexId("f"), "CABLE Input (VB-Audio Virtual Cable)", [], { reasonCode: "DEVICE_BUSY" }),
      output(hexId("8"), "CABLE Input (VB-Audio Virtual Cable)", [], {
        probe: { ...probe, currentError: "ERR" },
      }),
      output(hexId("9"), "CABLE Output (VB-Audio Virtual Cable)", []),
      output("1".repeat(64), "VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)", []),
      output("2".repeat(64), "CABLE Input (Other)", []),
      output("3".repeat(64), "CABLE Input (VB-Audio Virtual Cable) 副本", []),
      output("4".repeat(64), "虚拟声卡", []),
      { id: "5".repeat(64), kind: "audioinput", label: "CABLE Input", roles: ["multimedia"], probe },
    ];
    const result = inventory(devices);
    expect(result.cables.map((d) => d.id)).toEqual([cableNamed.id, cableBare.id]);
    expect(result.outputs.every((d) => d.kind === "audiooutput")).toBe(true);
    expect(result.outputs.map((d) => d.id)).not.toContain("5".repeat(64));
    expect(result.destinations.map((d) => d.id)).toEqual([headphones.id, speakers.id]);
    expect(result.current).toEqual({
      multimedia: speakers.id,
      console: headphones.id,
      communications: headphones.id,
    });
  });

  it("只在与原设备一致或全部接入且通话未变时合成回环路由，用户改过设备则保留新选择", () => {
    const ready = inspectPlayback(switched, savedPlan);
    expect(ready).toEqual({
      restored: false,
      changed: [],
      assigned: ["multimedia", "console"],
      reason: "",
      route: { kind: "loopback", inputId: cableBare.id, outputId: headphones.id, micId: null, micGainDb: 0 },
    });
    const original = inspectPlayback([headphones, speakers, cableBare], savedPlan);
    expect(original.restored).toBe(true);
    expect(original.route).toBeUndefined();
    expect(original.reason).toBe("普通播放还没有全部接入，请检查默认播放设备。");

    const other = output(hexId("e"), "显示器音箱", ["multimedia", "console"]);
    const changed = inspectPlayback(
      [{ ...headphones, roles: ["communications"] }, { ...speakers, roles: [] }, { ...cableBare, roles: [] }, other],
      savedPlan,
    );
    expect(changed.restored).toBe(false);
    expect(changed.changed).toEqual(["multimedia", "console"]);
    expect(changed.assigned).toEqual([]);
    expect(changed.reason).toBe("Windows 的播放选择已改变。保留你的新选择，请重新核对。");
    expect(changed.route).toBeUndefined();
  });

  it("保留原有的缺设备、缺虚拟入口和通话设备变化校验", () => {
    const solo = { ...speakers, roles: ["multimedia", "console", "communications"] };
    expect(inspectPlayback([solo, cableBare], savedPlan).reason).toBe(
      "所选耳机或音箱不可用，请重连。不会自动改用其他设备。",
    );
    expect(inspectPlayback([headphones, speakers], savedPlan).reason).toBe(
      "原来的虚拟播放入口不可用，请检查组件或恢复系统播放。",
    );
    const commsToCable = inspectPlayback(
      [
        { ...headphones, roles: [] },
        { ...speakers, roles: [] },
        { ...cableBare, roles: allRoles },
      ],
      savedPlan,
    );
    expect(commsToCable.assigned).toEqual(["multimedia", "console", "communications"]);
    expect(commsToCable.reason).toBe("通话输出也发生了变化，请先恢复通话设备。");
    expect(commsToCable.route).toBeUndefined();
    const duplicated = inspectPlayback([headphones, speakers, { ...cableBare, roles: ["multimedia"] }], savedPlan);
    expect(duplicated.reason).toBe("暂时无法核对 Windows 默认设备，请刷新。");
  });
});

describe("播放方案存档", () => {
  it("只恢复通过校验的方案，源和原设备不能相同", () => {
    expect(readPlayback()).toBeUndefined();
    expect(savePlayback(savedPlan)).toBe(true);
    expect(readPlayback()).toEqual(savedPlan);
    for (const invalid of [
      { ...savedPlan, source: "not-an-endpoint" },
      { ...savedPlan, destination: savedPlan.source },
      { ...savedPlan, original: { ...savedPlan.original, multimedia: savedPlan.source } },
      { ...savedPlan, original: { ...savedPlan.original, communications: "" } },
    ]) {
      expect(savePlayback(invalid)).toBe(false);
      expect(readPlayback()).toBeUndefined();
      localStorage.clear();
    }
  });

  it("本机存储不可用时不会自动推断声音去向", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw Error("blocked");
    });
    expect(savePlayback(savedPlan)).toBe(false);
    expect(readPlayback()).toBeUndefined();
  });
});

describe("ComputerPlayback 面板", () => {
  it("快捷模式启动时自动选择当前硬件耳机与 CABLE Input 并直接请求接管", async () => {
    const current = { ...headphones, roles: allRoles };
    const { ui, refresh } = open([current, { ...speakers, roles: [] }, cableNamed], { autoStart: true });
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(ui.emitted("start")).toEqual([
      [
        {
          kind: "loopback",
          inputId: cableNamed.id,
          outputId: current.id,
          micId: null,
          micGainDb: 0,
          takeover: true,
        },
      ],
    ]);
    expect(readPlayback()).toBeUndefined();
  });

  it("默认输出已指向虚拟线或缺少标准入口时不自动接管", async () => {
    const switchedDevices = [
      { ...headphones, roles: ["communications"] },
      { ...cableNamed, roles: ["console", "multimedia"] },
    ];
    const first = open(switchedDevices, { autoStart: true });
    await flushPromises();
    expect(first.refresh).not.toHaveBeenCalled();
    expect(first.ui.emitted("start")).toBeUndefined();
    expect(first.ui.text()).toContain(t.reset);
    close(first.ui);

    const second = open([{ ...headphones, roles: allRoles }], { autoStart: true });
    await flushPromises();
    expect(second.refresh).not.toHaveBeenCalled();
    expect(second.ui.emitted("start")).toBeUndefined();
    expect(second.ui.text()).toContain(t.installTitle);
  });

  it("自动接管清理已恢复的旧手动方案，但保留尚未恢复的方案供核对", async () => {
    const original = { multimedia: headphones.id, console: headphones.id, communications: headphones.id };
    const saved = { original, source: cableNamed.id, destination: headphones.id };
    savePlayback(saved);
    const restored = open([{ ...headphones, roles: allRoles }, cableNamed], { autoStart: true });
    await flushPromises();
    expect(readPlayback()).toBeUndefined();
    expect(restored.ui.emitted("start")?.[0]?.[0]).toMatchObject({
      kind: "loopback",
      inputId: cableNamed.id,
      outputId: headphones.id,
      takeover: true,
    });
    close(restored.ui);

    savePlayback(saved);
    const interrupted = open(
      [
        { ...headphones, roles: ["communications"] },
        { ...cableNamed, roles: ["console", "multimedia"] },
      ],
      { autoStart: true },
    );
    await flushPromises();
    expect(readPlayback()).toEqual(saved);
    expect(interrupted.refresh).not.toHaveBeenCalled();
    expect(interrupted.ui.emitted("start")).toBeUndefined();
  });

  it("未检测到 VB-CABLE 时给出安装步骤、官网地址和链接，不显示设备选择也不自动安装", async () => {
    const { ui, refresh } = open([headphones, speakers]);
    const card = ui.get('[data-testid="computer-install"]');
    expect(card.text()).toContain(t.installTitle);
    expect(card.text()).toContain("捐赠");
    expect(card.text()).toContain("不捆绑");
    expect(card.text()).toContain("不自动安装");
    expect(card.text()).toContain("不会静默运行安装程序");
    expect(card.text()).toContain("VBCABLE_Setup_x64.exe");
    expect(card.text()).toContain("装好后只需设置一次，以后不用重复");
    expect(card.text()).toContain("卸载时先用原安装器移除");
    for (const stepText of t.installSteps) expect(card.text()).toContain(stepText);
    expect(card.text()).toContain(t.installUrl);
    expect(card.text()).toContain(t.installLink);
    expect(card.text()).toContain(t.installNote);
    expect(card.get('[data-testid="computer-install-url"]').text()).toBe("vb-audio.com/Cable/");
    expect(card.find("a[href]").exists()).toBe(false);
    expect(ui.find("select").exists()).toBe(false);
    expect(ui.find('[data-testid="computer-steps"]').exists()).toBe(false);
    expect(ui.findAll("button").some((item) => item.text() === t.prepare)).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    await button(ui, t.check).trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("按步骤选择耳机与虚拟入口，记住原设备后再核对开启电脑调音", async () => {
    const { ui, refresh } = open([headphones, speakers, cableBare]);
    expect(ui.find('[data-testid="computer-install"]').exists()).toBe(false);
    const selects = ui.findAll("select");
    expect(selects).toHaveLength(2);
    expect(step(ui).text()).toContain(t.steps[0]!.title);
    expect(button(ui, t.prepare).attributes("disabled")).toBeDefined();
    await selects[0]!.setValue(headphones.id);
    await selects[1]!.setValue(cableBare.id);
    expect(step(ui).text()).toContain(t.steps[1]!.title);
    expect(button(ui, t.prepare).attributes("disabled")).toBeUndefined();
    await button(ui, t.prepare).trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(readPlayback()).toEqual(savedPlan);
    expect(ui.text()).toContain(t.setup);
    expect(ui.text()).toContain(t.settingsHint);
    expect(ui.get('a[href="ms-settings:sound"]').text()).toBe(t.settings);
    expect(step(ui).text()).toContain(t.steps[3]!.title);
    await ui.setProps({ devices: switched });
    expect(ui.text()).toContain(t.restore);
    expect(ui.text()).toContain(t.settingsHint);
    expect(step(ui).text()).toContain(t.steps[2]!.title);
    expect(ui.emitted("start")).toBeUndefined();
    await button(ui, t.connect).trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(ui.emitted("start")).toEqual([
      [{ kind: "loopback", inputId: cableBare.id, outputId: headphones.id, micId: null, micGainDb: 0 }],
    ]);
  });

  it("用户后来改过默认设备时保留新选择并提示重新核对，不合成路由", async () => {
    expect(savePlayback(savedPlan)).toBe(true);
    const other = output(hexId("e"), "显示器音箱", ["multimedia", "console"]);
    const { ui, refresh } = open([
      { ...headphones, roles: ["communications"] },
      { ...speakers, roles: [] },
      cableBare,
      other,
    ]);
    expect(ui.text()).toContain("Windows 的播放选择已改变。保留你的新选择，请重新核对。");
    expect(ui.text()).toContain(other.label);
    expect(button(ui, t.forget).attributes("disabled")).toBeUndefined();
    await button(ui, t.connect).trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(ui.emitted("start")).toBeUndefined();
    await button(ui, t.forget).trigger("click");
    await flushPromises();
    expect(readPlayback()).toBeUndefined();
    expect(ui.emitted("start")).toBeUndefined();
  });

  it("停止前必须先在 Windows 恢复原默认设备", async () => {
    expect(savePlayback(savedPlan)).toBe(true);
    const { ui, refresh } = open(switched, { active: true, muted: true });
    expect(ui.text()).toContain(t.muted);
    expect(ui.text()).toContain(t.restoreHint);
    await button(ui, t.stop).trigger("click");
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(ui.emitted("stop")).toBeUndefined();
    await ui.setProps({ devices: [headphones, speakers, cableBare] });
    expect(ui.text()).toContain(t.original);
    expect(step(ui).text()).toContain(t.steps[4]!.title);
    await button(ui, t.stop).trigger("click");
    await flushPromises();
    expect(ui.emitted("stop")).toEqual([[]]);
  });

  it("窗口重新可见时在未锁定时自动刷新一次，并移除监听", async () => {
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const { ui, refresh } = open([headphones, speakers, cableBare]);
    expect(refresh).not.toHaveBeenCalled();
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(refresh).not.toHaveBeenCalled();
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(2);
    await ui.setProps({ busy: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(2);
    await ui.setProps({ busy: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(3);
    close(ui);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("自动刷新进行中不会因可见与聚焦同时触发而重复请求", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const resolvers: (() => void)[] = [];
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    track(
      mount(ComputerPlayback, {
        props: { devices: [headphones, speakers, cableBare], busy: false, active: false, muted: false, refresh },
      }),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(refresh).toHaveBeenCalledTimes(1);
    resolvers.shift()!();
    await flushPromises();
    window.dispatchEvent(new Event("focus"));
    expect(refresh).toHaveBeenCalledTimes(2);
    resolvers.shift()!();
    await flushPromises();
  });
});
