// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, expect, it } from "vitest";
import type { NativeDevice } from "../../../src/app/live/nativeSources";
import { shortDeviceId } from "../../../src/core/live/diagnosticsAdapters";
import SystemSources from "../../../src/ui/live/SystemSources.vue";
import { systemSourcesText as t } from "../../../src/ui/i18n/catalog/systemSources";

enableAutoUnmount(afterEach);
const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };
const speaker: NativeDevice = {
  id: "a".repeat(64),
  label: "客厅音箱",
  kind: "audiooutput",
  roles: ["multimedia"],
  probe,
};
const phones = { ...speaker, id: "b".repeat(64), label: "有线耳机", roles: ["console"] };
const mic: NativeDevice = { ...speaker, id: "c".repeat(64), label: "桌面麦克风", kind: "audioinput" };
const initial = { kind: "loopback", inputId: speaker.id, outputId: null, micId: null, micGainDb: 0 };

function open(devices: NativeDevice[] = [phones, speaker, mic], loading = false) {
  const ui = mount(SystemSources, { props: { devices, busy: false, loading } });
  const select = (name: string) => ui.get<HTMLSelectElement>(`select[data-testid="${name}"]`);
  const button = (text: string) => ui.findAll("button").find((el) => el.text() === text)!;
  const start = ui.get<HTMLButtonElement>('[data-testid="system-start"]');
  return { ui, select, button, start };
}

it("推荐多媒体默认设备，保留原声，不自动开启试听或麦克风", async () => {
  const { ui, select, start, button } = open();
  expect(button(t.mode.loopback).attributes("aria-pressed")).toBe("true");
  expect(select("system-source").element.value).toBe(speaker.id);
  expect(select("system-source").text()).toContain(t.recommended);
  expect(ui.text()).toContain(t.original);
  expect(ui.find("input").exists()).toBe(false);
  expect(ui.emitted("start")).toBeUndefined();
  await start.trigger("click");
  expect(ui.emitted("start")).toEqual([[initial]]);
});

it("已有耳机用作音源时，说明播放器单独分流且不替用户切换设备", async () => {
  const { ui, select } = open();
  await select("system-source").setValue(phones.id);
  const help = ui.get('[data-testid="system-route-help"]');
  await help.get("summary").trigger("click");
  expect(help.text()).toContain("只把该播放器的输出改到那台设备");
  expect(select("system-source").element.value).toBe(phones.id);
  expect(select("system-output").element.value).toBe("");
  expect(ui.emitted("start")).toBeUndefined();
  await ui.setProps({ devices: [phones, mic] });
  expect(ui.find('[data-testid="system-route-help"]').exists()).toBe(false);
  expect(ui.text()).toContain(t.second);
});

it("试听必须主动选择不同设备，未选时不能误开只分析会话", async () => {
  const { ui, select, start, button } = open();
  expect(start.text()).toBe(t.start.loopback);
  expect(ui.text()).toContain(t.noPreview);
  await button(t.chooseOutput).trigger("click");
  expect(ui.find('[data-testid="system-start"]').exists()).toBe(false);
  expect(ui.text()).toContain(t.chooseHelp);
  expect(ui.emitted("start")).toBeUndefined();
  await select("system-output").setValue(phones.id);
  expect(ui.text()).toContain(t.active);
  expect(ui.text()).not.toContain(t.noPreview);
  await button(t.live).trigger("click");
  expect(ui.emitted("start")).toEqual([[{ ...initial, outputId: phones.id }]]);
  await select("system-output").setValue("");
  await button(t.only).trigger("click");
  await button(t.start.loopback).trigger("click");
  expect(ui.emitted("start")?.at(-1)).toEqual([initial]);
});

it("单设备引导到文件试听，不采集也不自动播放", async () => {
  const { ui, button } = open([speaker]);
  expect(ui.text()).not.toContain(t.chooseOutput);
  await button(t.filePreview).trigger("click");
  expect(ui.emitted("start")).toBeUndefined();
  expect(ui.text()).toContain(t.file);
  await button(t.start.file).trigger("click");
  expect(ui.emitted("start")).toEqual([[undefined]]);
});

it("同名设备附短码，切换来源时清除冲突的试听输出", async () => {
  const { ui, select, start } = open([speaker, { ...phones, label: speaker.label }, mic]);
  for (const d of [speaker, phones]) {
    expect(select("system-source").text()).toContain(`${speaker.label} ${shortDeviceId(d.id)}`);
    expect(ui.text()).not.toContain(d.id);
  }
  expect(ui.text()).not.toContain(shortDeviceId(mic.id));
  expect(Array.from(select("system-output").element.options, (o) => o.value)).toEqual(["", phones.id]);
  await select("system-output").setValue(phones.id);
  await start.trigger("click");
  await select("system-source").setValue(phones.id);
  expect(select("system-output").element.value).toBe("");
  await start.trigger("click");
  expect(ui.emitted("start")).toEqual([[{ ...initial, outputId: phones.id }], [{ ...initial, inputId: phones.id }]]);
});

it("混入麦克风后可半分贝调整，关闭时清零", async () => {
  const { ui, select, start } = open();
  await select("system-mic").setValue(mic.id);
  const slider = ui.get('input[type="range"]');
  expect(slider.attributes()).toMatchObject({ min: "-24", max: "12", step: "0.5", "aria-label": t.gain });
  const values = [-24, -3.5, 0.5, 12];
  for (const value of values) {
    await slider.setValue(String(value));
    expect(ui.text()).toContain(`${value} dB`);
    await start.trigger("click");
  }
  expect(ui.emitted("start")).toEqual(values.map((micGainDb) => [{ ...initial, micId: mic.id, micGainDb }]));
  await select("system-mic").setValue("");
  await start.trigger("click");
  expect(ui.emitted("start")?.at(-1)).toEqual([initial]);
});

it("监听只提交麦克风和监听输出，本地文件明确传 undefined", async () => {
  const { ui, select, button, start } = open();
  await button(t.mode.monitor).trigger("click");
  await select("monitor-output").setValue(phones.id);
  await start.trigger("click");
  await ui.setProps({ devices: [] });
  expect(start.element.disabled).toBe(true);
  await button(t.mode.file).trigger("click");
  expect(ui.find("select, input").exists()).toBe(false);
  await start.trigger("click");
  expect(ui.emitted("start")).toEqual([[{ kind: "monitor", inputId: mic.id, outputId: phones.id }], [undefined]]);
});

it("加载和等待确认时阻止重复提交，刷新只发出事件", async () => {
  const { ui, start, button } = open([], true);
  expect(ui.get('[role="status"]').text()).toBe(t.loading);
  expect(start.element.disabled).toBe(true);
  await ui.setProps({ devices: [speaker], loading: false });
  expect(ui.text()).toContain(t.second);
  expect(ui.text()).toContain(t.missingInput);
  expect(start.element.disabled).toBe(false);
  await button(t.refresh).trigger("click");
  expect(ui.emitted("refresh")).toEqual([[]]);
  await ui.setProps({ busy: true });
  expect(ui.text()).toContain(t.waiting);
  expect(ui.find("button:enabled, select:enabled").exists()).toBe(false);
  expect(ui.emitted("start")).toBeUndefined();
});

it("不推荐不支持或被占用的设备，没有可用输出时禁止采集", async () => {
  const unsupported = { ...speaker, probe: { ...probe, supported: false } };
  const { ui, select, start } = open([unsupported, phones, { ...mic, reasonCode: "DEVICE_BUSY" }]);
  expect(select("system-source").element.value).toBe(phones.id);
  expect(select("system-source").get("option:disabled").text()).toContain(t.unsupported);
  expect(select("system-mic").text()).toContain(t.occupied);
  await ui.setProps({ devices: [unsupported] });
  expect(start.element.disabled).toBe(true);
  expect(ui.text()).toContain(t.unsupportedOutput);
  await ui.setProps({ devices: [] });
  expect(ui.text()).toContain(t.missingOutput);
});

it("设备刷新时不自动更换已选麦克风，仍可手动关闭", async () => {
  const { ui, select, start } = open();
  await select("system-mic").setValue(mic.id);
  await ui.setProps({ devices: [speaker, { ...mic, id: "d".repeat(64) }] });
  expect(ui.text()).toContain(t.unavailable);
  expect(start.element.disabled).toBe(true);
  await select("system-mic").setValue("");
  await start.trigger("click");
  expect(ui.emitted("start")).toEqual([[initial]]);
});
