// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { Capabilities, NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { controls, defaults, preset, type Patch } from "../../../src/core/live/parameters";
import { addSound, bookKey, exportSound, importSound, openBook, sound } from "../../../src/core/live/nativePresetBook";
import NativePresets from "../../../src/ui/live/NativePresets.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});
const output = "aa".repeat(32);
const key = bookKey(output, "main");
const caps: Capabilities = Object.fromEntries(
  controls.map(
    ({ id, min, max }) =>
      [
        id,
        {
          supported: true,
          authorization: "granted",
          backend: "native",
          range: [min, max],
          reasonCode: null,
        },
      ] as const,
  ),
);
function snapshot(params: Patch = {}, revision = 1, outputId = output): NativeSnapshot {
  return {
    sessionId: "s",
    epoch: 1,
    revision,
    sequence: 1,
    frame: "64",
    rate: 48000,
    state: "running",
    recording: "off",
    emergency: false,
    channelId: "main",
    mode: "silence",
    outputId,
    inputId: null,
    callbacks: 1,
    periodFrames: 64,
    bufferFrames: 128,
    params: { ...defaults(), ...params },
  };
}
function render(initial = snapshot()) {
  const ui = mount(NativePresets, { props: { snapshot: initial, caps, disabled: false } });
  const quick = (id: string) => ui.get(`[data-testid="native-preset-quick-${id}"]`).trigger("click");
  const click = (label: string) =>
    ui
      .findAll("button")
      .find((button) => button.text() === label)!
      .trigger("click");
  const read = () => openBook(localStorage, key).initial;
  return { ui, quick, click, read };
}

it("applies a safe preset once in one batch and only lights it on the matching receipt", async () => {
  const before: Patch = { ...defaults(), bypass: 1, mute: 1, level: -8, send0: 5 };
  const { ui, quick } = render(snapshot({ bypass: 1, mute: 1, level: -8, send0: 5 }));
  const target = preset("pop", 1);
  const expected = Object.fromEntries(Object.entries(target).filter(([key, value]) => before[key] !== value));
  await quick("pop");
  const patch = ui.emitted("edit")![0]![0] as Patch;
  expect(patch).toEqual(expected);
  expect(patch.bypass).toBe(0);
  for (const key of ["mute", "level", "pan", "pre", "send0"]) expect(patch).not.toHaveProperty(key);
  expect(ui.get('[data-testid="native-preset-current"]').text()).not.toContain("流行");
  await ui.setProps({ snapshot: snapshot({ ...target, mute: 1, level: -8, send0: 5 }, 2) });
  expect(ui.get('[data-testid="native-preset-current"]').text()).toContain("流行");
  expect(ui.emitted("edit")).toHaveLength(1);
  await quick("pop");
  expect(ui.emitted("edit")).toHaveLength(1);
});

it("blocks quick changes on denied capability, emergency or disabled state", async () => {
  const { ui, quick } = render();
  await ui.setProps({ caps: { ...caps, speech: { ...caps.speech!, supported: false } } });
  await quick("pop");
  expect(ui.get('[role="alert"]').text()).toContain("整批");
  expect(ui.emitted("edit")).toBeUndefined();
  await ui.setProps({ caps, snapshot: { ...snapshot(), emergency: true } });
  await quick("pop");
  await ui.setProps({ disabled: true, snapshot: snapshot() });
  await quick("pop");
  expect(ui.emitted("edit")).toBeUndefined();
});

it("never raises a manually lowered input gain when applying a preset", async () => {
  const { ui, quick } = render(snapshot({ "input.gainDb": -10 }));
  await quick("pop");
  const patch = ui.emitted("edit")![0]![0] as Patch;
  expect(patch["input.gainDb"] ?? -10).toBe(-10);
  expect(patch).toMatchObject({ speech: 1.2, bass: 0.8 });
});

it.each([-10, 0, 2.5])("预设保留手调输入 %s dB，切出长听恢复基准，强度不叠加", async (gain) => {
  const { ui, quick, click } = render(snapshot({ "input.gainDb": gain }));
  await quick("electronic");
  expect(ui.emitted("edit")![0]![0]).not.toHaveProperty(["input.gainDb"]);
  await ui.setProps({ snapshot: snapshot({ ...preset("electronic", 1), "input.gainDb": gain }, 2) });
  await quick("rest");
  expect(ui.emitted("edit")![1]![0]).toMatchObject({ "input.gainDb": gain - 1.2 });
  await ui.setProps({ snapshot: snapshot({ ...preset("rest", 1), "input.gainDb": gain - 1.2 }, 3) });
  await click("强");
  expect(ui.emitted("edit")![2]![0]).toMatchObject({ "input.gainDb": gain - 1.8 });
  await ui.setProps({ snapshot: snapshot({ ...preset("rest", 1.5), "input.gainDb": gain - 1.8 }, 4) });
  await quick("film");
  expect(ui.emitted("edit")![3]![0]).toMatchObject({ "input.gainDb": gain });
});

it("keeps confirmed film edits as recoverable drafts across switching and restart without applying to a new output", async () => {
  const { ui, quick, read } = render();
  const film = preset("film", 1);
  const edited = { ...film, speech: 4, auto: 1, "g10.3": 2 };
  await quick("film");
  expect(read().last).toBe("");
  await ui.setProps({ snapshot: snapshot(film, 2) });
  await ui.setProps({ snapshot: snapshot(edited, 3) });
  await ui.setProps({ snapshot: snapshot({ ...edited, bypass: 1 }, 4) });
  expect(read().drafts["film:1"]).toEqual(sound(edited));
  await quick("pop");
  await ui.setProps({ snapshot: snapshot(preset("pop", 1), 5) });
  ui.unmount();

  const reopened = render();
  expect(reopened.ui.emitted("edit")).toBeUndefined();
  await reopened.click("恢复草稿 · 电影 标准");
  expect(reopened.ui.emitted("edit")![0]![0]).toMatchObject({ speech: 4, auto: 1, "g10.3": 2 });
  await reopened.ui.setProps({ snapshot: snapshot(edited, 2) });
  await reopened.ui.setProps({ snapshot: snapshot({}, 1, "bb".repeat(32)) });
  await reopened.quick("film");
  const target = preset("film", 1);
  const expected = Object.fromEntries(Object.entries(target).filter(([key, value]) => defaults()[key] !== value));
  expect(reopened.ui.emitted("edit")![1]![0]).toEqual(expected);
  expect(openBook(localStorage, bookKey(output, "main", 2)).initial.drafts).toEqual({});
});

it("keeps saved versions independent, refuses name collisions and confirms soft deletion", async () => {
  const { ui, click, read } = render(snapshot({ speech: 4, mute: 1, bypass: 1 }));
  const input = ui.get("input");
  await input.setValue("剧场");
  await click("另存为我的音效");
  await input.setValue("影院");
  await click("重命名");
  await input.setValue("副本");
  await click("复制");
  await click("导出到文本框");
  const text = ui.get("textarea").element.value;
  expect(text).not.toContain(output);
  expect(importSound(text).values).toEqual(sound(snapshot({ speech: 4 }).params));
  await click("导入到当前设备");
  expect(ui.text()).toContain("名称已存在");
  await input.setValue("导入");
  await click("导入到当前设备");
  expect(read().saved.map((entry) => entry.name)).toEqual(["影院", "副本", "导入"]);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await click("删除");
  expect(read().saved[2]!.deleted).toBe(false);
  await click("删除");
  expect(read().saved[2]!.deleted).toBe(true);
  await click("恢复已删除音效");
  expect(read().saved[2]!.deleted).toBe(false);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(ui.emitted("edit")).toBeUndefined();
});

it("rejects partial, unsafe, malformed and incompatible imports", () => {
  const format = JSON.parse(exportSound({ id: "x", name: "test", values: sound(defaults()), deleted: false }));
  for (const values of [
    { speech: 2 },
    { ...format.values, mute: 0 },
    { ...format.values, speech: 30 },
    { ...format.values, bass: "1" },
  ]) {
    expect(() => importSound(JSON.stringify({ ...format, values }))).toThrow();
  }
  expect(() => importSound(JSON.stringify({ ...format, version: 9 }))).toThrow();
  expect(() => importSound("{")).toThrow();
});

it("keeps built-in selection working with a stale book and rejects mismatched receipts", async () => {
  const { ui, quick, click, read } = render();
  openBook(localStorage, key).update((data) => addSound(data, "外部", defaults()));
  await quick("film");
  expect(ui.emitted("edit")).toHaveLength(1);
  expect(ui.text()).toContain("其他窗口");
  expect(read().saved.map((entry) => entry.name)).toEqual(["外部"]);
  await click("重新加载");
  expect(ui.text()).not.toContain("其他窗口");
  await quick("film");
  await ui.setProps({ snapshot: snapshot({ speech: 1 }, 2) });
  expect(read().drafts).toEqual({});
  expect(ui.text()).toContain("快照与提交不一致");
});

it("separates strengths and clears the draft only when the sound returns to the factory preset", async () => {
  const { ui, click, read } = render(snapshot(preset("film", 1)));
  const standard = preset("film", 1);
  await ui.setProps({ snapshot: snapshot({ ...standard, auto: 1 }, 2) });
  expect(read().drafts["film:1"]).toEqual(sound({ ...standard, auto: 1 }));
  await click("强");
  const strong = preset("film", 1.5);
  expect(ui.emitted("edit")![0]![0]).toMatchObject({
    speech: strong.speech,
    auto: 0,
    "g10.6": strong["g10.6"],
  });
  await ui.setProps({ snapshot: snapshot(strong, 3) });
  await click("标准");
  expect(ui.emitted("edit")![1]![0]).toMatchObject({
    speech: standard.speech,
    "g10.3": standard["g10.3"],
    "g10.6": standard["g10.6"],
  });
  expect((ui.emitted("edit")![1]![0] as Patch).auto).toBeUndefined();
  await ui.setProps({ snapshot: snapshot(standard, 4) });
  expect(read().drafts["film:1"]).toBeDefined();
  await click("恢复草稿 · 电影 标准");
  await ui.setProps({ snapshot: snapshot({ ...standard, auto: 1 }, 5) });
  expect(read().drafts["film:1"]).toBeDefined();
  await ui.setProps({ snapshot: snapshot(standard, 6) });
  expect(read().drafts).toEqual({});
});

it("protects concurrent writes, corrupt books and failed writes", () => {
  const first = openBook(localStorage, key);
  const stale = openBook(localStorage, key);
  first.update((data) => addSound(data, "first", defaults()));
  expect(() => stale.update((data) => addSound(data, "other", defaults()))).toThrow("其他窗口");
  expect(openBook(localStorage, key).initial.saved).toHaveLength(1);
  localStorage.setItem(key, "{");
  expect(() => openBook(localStorage, key)).toThrow();
  expect(localStorage.getItem(key)).toBe("{");
  const store = openBook(
    {
      getItem: () => null,
      setItem: () => {
        throw Error("quota");
      },
    },
    key,
  );
  expect(() => store.update((data) => addSound(data, "fail", defaults()))).toThrow("quota");
  expect(store.initial.saved).toHaveLength(0);
});
