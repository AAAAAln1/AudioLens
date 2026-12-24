// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, expect, it } from "vitest";
import { groups, transaction, type Capabilities, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { controls, defaults, listening, preset, type Patch } from "../../../src/core/live/parameters";
import { liveText as l } from "../../../src/ui/i18n/catalog/live";
import { nativeText as n } from "../../../src/ui/i18n/catalog/native";
import NativePresets from "../../../src/ui/live/NativePresets.vue";

enableAutoUnmount(afterEach);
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
function snapshot(params: Patch = {}): NativeSnapshot {
  return {
    sessionId: "s1",
    epoch: 1,
    revision: 2,
    sequence: 3,
    frame: "64",
    rate: 48000,
    state: "running",
    recording: "off",
    emergency: false,
    channelId: "main",
    mode: "silence",
    outputId: "ab".repeat(32),
    inputId: null,
    callbacks: 1,
    periodFrames: 64,
    bufferFrames: 128,
    params: { ...defaults(), ...params },
  };
}
function render(s = snapshot()) {
  const ui = mount(NativePresets, { props: { snapshot: s, caps, disabled: false } });
  const [name, strength] = ui.findAll("select");
  return {
    ui,
    name: name!,
    strength: strength!,
    current: ui.get('[data-testid="native-preset-current"]'),
  };
}

it("exposes main voice and connected sends without independent cue or sidechain", () => {
  const ids = groups(snapshot()).flat();
  expect(ids).toEqual(
    expect.arrayContaining([
      "hpfOn",
      "hpf",
      "gateOn",
      "gate",
      "noise",
      "essOn",
      "ess",
      "compOn",
      "threshold",
      "ratio",
      "attack",
      "release",
      "makeup",
      "auto",
      "target",
      "pan",
      "mute",
      "send0",
    ]),
  );
  for (const id of ["pre", "send2", "send1", "solo", "side", "duck"]) expect(ids).not.toContain(id);
  const recording = groups({ ...snapshot(), canRecord: true }).flat();
  expect(recording).toEqual(expect.arrayContaining(["pre", "send2"]));
  expect(recording).not.toContain("send1");
});

it("recognizes all snapshot presets independently of fader and route changes", async () => {
  const { ui, name, strength, current } = render();
  expect(name.findAll("option")).toHaveLength(10);
  expect(strength.findAll("option")).toHaveLength(3);
  expect(ui.text()).toContain(n.silentGraph);
  for (const [index, id] of Object.keys(listening).entries()) {
    for (const [level, intensity] of [0.5, 1, 1.5].entries()) {
      await ui.setProps({ snapshot: snapshot({ ...preset(id, intensity), level: -12, mute: 1, send0: 10 }) });
      expect(current.text()).toContain(l.presets[index]);
      expect(current.text()).toContain(id === "flat" ? n.preset.flat : l.levels[level]);
    }
  }
  await ui.setProps({ snapshot: snapshot({ gate: -30 }) });
  expect(current.text()).toContain(l.custom);
  expect(ui.emitted("edit")).toBeUndefined();
});

it("applies presets and strengths immediately in one batch and lights them only after the receipt", async () => {
  const s = snapshot({ pan: 1, mute: 1, pre: 1, send0: 42, send1: 30, send2: 5, level: -8, gateOn: 1, "g31.2": 2 });
  const { ui, name, strength, current } = render(s);
  expect(ui.find('[data-testid="native-preset-apply"]').exists()).toBe(false);
  const target = preset("pop", 1);
  const expected = Object.fromEntries(Object.entries(target).filter(([key, value]) => s.params[key] !== value));
  await name.setValue("pop");
  const patch = ui.emitted("edit")![0]![0] as Patch;
  expect(patch).toEqual(expected);
  expect(transaction(s, caps, patch, "test").args.edits).toHaveLength(Object.keys(patch).length);
  for (const key of ["pan", "mute", "pre", "level", "send0", "send1", "send2"]) expect(patch).not.toHaveProperty(key);
  // 只有回执确认后才切换归属，未确认前不误导
  expect(current.text()).toContain(l.custom);

  const after = { ...s, revision: s.revision + 1, params: { ...s.params, ...patch } };
  await ui.setProps({ snapshot: after });
  expect(current.text()).toContain(l.presets[1]);
  expect(current.text()).toContain(l.levels[1]);

  const strong = preset("pop", 1.5);
  const expectedStrong = Object.fromEntries(Object.entries(strong).filter(([key, value]) => after.params[key] !== value));
  await strength.setValue("1.5");
  expect(ui.emitted("edit")).toHaveLength(2);
  expect(ui.emitted("edit")![1]![0]).toEqual(expectedStrong);
  const strongReceipt = { ...after, revision: after.revision + 1, params: { ...after.params, ...expectedStrong } };
  await ui.setProps({ snapshot: strongReceipt });
  expect(current.text()).toContain(l.presets[1]);
  expect(current.text()).toContain(l.levels[2]);
  for (const key of ["pan", "mute", "pre", "level", "send0", "send1", "send2"]) {
    expect(strongReceipt.params[key]).toBe(s.params[key]);
  }

  // 同一预设重复点击不产生多余事务
  await ui.get('[data-testid="native-preset-quick-pop"]').trigger("click");
  expect(ui.emitted("edit")).toHaveLength(2);
  expect(ui.text()).toContain(n.preset.unchanged);
});

it("blocks whole batches on missing, unsupported, denied or out-of-range changes and emergency", async () => {
  for (const override of [{ supported: false }, { authorization: "denied" as const }, { range: [0, 2] }]) {
    const { ui, name } = render();
    await ui.setProps({ caps: { ...caps, speech: { ...caps.speech!, ...override } } });
    await name.setValue("pop");
    expect(ui.text()).toContain(n.preset.blocked);
    expect(ui.emitted("edit")).toBeUndefined();
    ui.unmount();
  }
  const missing = snapshot();
  delete missing.params.speech;
  const partial = render(missing);
  await partial.name.setValue("pop");
  expect(partial.ui.text()).toContain(n.preset.blocked);
  expect(partial.ui.emitted("edit")).toBeUndefined();
  partial.ui.unmount();

  const emergency = render({ ...snapshot(), emergency: true });
  await emergency.ui.get('[data-testid="native-preset-quick-pop"]').trigger("click");
  expect(emergency.ui.emitted("edit")).toBeUndefined();
  const disabled = render();
  await disabled.ui.setProps({ disabled: true });
  await disabled.ui.get('[data-testid="native-preset-quick-pop"]').trigger("click");
  expect(disabled.ui.emitted("edit")).toBeUndefined();
});
