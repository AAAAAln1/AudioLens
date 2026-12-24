// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, expect, it } from "vitest";
import type { Capabilities, NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { controls, defaults, type Patch } from "../../../src/core/live/parameters";
import SystemEqualizer from "../../../src/ui/live/SystemEqualizer.vue";

enableAutoUnmount(afterEach);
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
function render(params: Patch = {}) {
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
  const ui = mount(SystemEqualizer, { props: { snapshot: snapshot(params), caps, disabled: false } });
  const get = (id: string) => ui.get<HTMLInputElement>(`[data-testid="system-eq-${id}"]`);
  const drag = async (id: string, value: number) => {
    get(id).element.value = String(value);
    await get(id).trigger("input");
  };
  return { ui, caps, get, drag };
}

it("keeps a local preview through snapshots, emits once and falls back to the latest confirmed value", async () => {
  const { ui, get, drag } = render();
  expect(ui.findAll('[aria-orientation="vertical"]')).toHaveLength(10);
  const band = get("g10.0");
  await drag("g10.0", 4);
  await drag("g10.0", 4.5);
  await ui.setProps({ snapshot: { ...snapshot({ "g10.0": -2, bass: 3 }), revision: 3 } });
  expect(band.element.value).toBe("4.5");
  expect(band.attributes("aria-valuetext")).toBe("+4.5 dB");
  expect(get("bass").element.value).toBe("3");
  expect(ui.emitted("edit")).toBeUndefined();
  await band.trigger("pointerup");
  await band.trigger("change");
  await band.trigger("blur");
  expect(ui.emitted("edit")).toEqual([[{ "g10.0": 4.5 }]]);
  expect(band.element.value).toBe("-2");
  await ui.setProps({ snapshot: snapshot({ "g10.0": 4.5 }) });
  expect(band.element.value).toBe("4.5");
});

it("resets changed bands atomically and leaves other controls and drafts untouched", async () => {
  const { ui, get, caps } = render({ "g10.1": -3, "g10.9": 1, "g31.0": 2, bass: 3, eqOff: 1 });
  await get("flat").trigger("click");
  expect(ui.emitted("edit")).toEqual([[{ "g10.1": 0, "g10.9": 0 }]]);
  await ui.setProps({ caps: { ...caps, "g10.9": { ...caps["g10.9"]!, supported: false } } });
  expect(get("flat").element.disabled).toBe(true);
  expect(get("g10.9").element.disabled).toBe(true);
});

it("never switches layouts and keeps bypass switches independent", async () => {
  const { ui, get } = render({ graphic31: 1, "g10.2": 5, bypass: 1 });
  expect(get("flat").element.disabled).toBe(true);
  expect(get("g10.2").element.disabled).toBe(true);
  await get("bypass").trigger("click");
  await get("eqOff").trigger("click");
  expect(get("bypass").attributes("aria-checked")).toBe("true");
  expect(ui.emitted("edit")).toEqual([[{ bypass: 0 }], [{ eqOff: 1 }]]);
});

it("全平时明确提示，点一次只减右侧五段，可切原声并整组归零", async () => {
  const { ui, get } = render();
  const s = { ...snapshot(), mode: "loopback" as const, inputId: "cd".repeat(32), outputSuppressed: false };
  await ui.setProps({ snapshot: s });
  expect(get("audible").text()).toContain("十段目前都是 0 dB");
  expect(ui.emitted("edit")).toBeUndefined();
  await get("cut").trigger("click");
  const cut = { "g10.5": -12, "g10.6": -12, "g10.7": -12, "g10.8": -12, "g10.9": -12 };
  expect(ui.emitted("edit")).toEqual([[cut]]);
  await ui.setProps({ snapshot: { ...s, params: { ...s.params, ...cut } } });
  expect(ui.find('[data-testid="system-eq-cut"]').exists()).toBe(false);
  await get("bypass").trigger("click");
  await get("flat").trigger("click");
  expect(ui.emitted("edit")?.slice(1)).toEqual([
    [{ bypass: 1 }],
    [{ "g10.5": 0, "g10.6": 0, "g10.7": 0, "g10.8": 0, "g10.9": 0 }],
  ]);
});

it("保留自定曲线及旁路，权限不足、录音或等待恢复时不提供衰减示例", async () => {
  const { ui, caps } = render();
  const s = { ...snapshot(), mode: "loopback" as const, inputId: "cd".repeat(32), outputSuppressed: false };
  for (const change of [{ "g10.0": 1 }, { eqOff: 1 }, { bypass: 1 }, { graphic31: 1 }]) {
    await ui.setProps({ snapshot: { ...s, params: { ...s.params, ...change } } });
    expect(ui.find('[data-testid="system-eq-cut"]').exists()).toBe(false);
  }
  await ui.setProps({ snapshot: { ...s, recording: "active" } });
  expect(ui.find('[data-testid="system-eq-cut"]').exists()).toBe(false);
  await ui.setProps({ snapshot: s, tone: { bass: 1 } });
  expect(ui.find('[data-testid="system-eq-cut"]').exists()).toBe(false);
  await ui.setProps({ tone: undefined, caps: { ...caps, "g10.8": { ...caps["g10.8"]!, range: [-6, 6] } } });
  expect(ui.find('[data-testid="system-eq-cut"]').exists()).toBe(false);
  expect(ui.emitted("edit")).toBeUndefined();
});

it("主声道静音或关闭节目发送时不显示正在听调音", async () => {
  const { ui, get } = render();
  for (const change of [{ mute: 1 }, { send0: 0 }]) {
    await ui.setProps({
      snapshot: { ...snapshot(change), mode: "loopback", inputId: "cd".repeat(32), outputSuppressed: false },
    });
    expect(get("inactive").text()).toContain("听不到主声道");
    expect(ui.find('[data-testid="system-eq-audible"]').exists()).toBe(false);
  }
});

it("respects asymmetric limits, key repeats, cancellation and application fader scope", async () => {
  const { ui, caps, get, drag } = render();
  await ui.setProps({ caps: { ...caps, bass: { ...caps.bass!, range: [-2.35, 3.55] } } });
  const bass = get("bass");
  expect(bass.element.min).toBe("-2.3");
  expect(bass.element.max).toBe("3.5");
  await bass.trigger("keydown", { key: "End" });
  await bass.trigger("keydown", { key: "Escape" });
  await bass.trigger("keyup", { key: "End" });
  await bass.trigger("keydown", { key: "ArrowDown" });
  await bass.trigger("keydown", { key: "ArrowDown" });
  expect(ui.emitted("edit")).toBeUndefined();
  await bass.trigger("keyup", { key: "ArrowDown" });
  await drag("level", -8);
  await get("level").trigger("change");
  expect(ui.emitted("edit")).toEqual([[{ bass: -0.2 }], [{ level: -8 }]]);
});

it("discards interrupted edits and never invents missing values", async () => {
  const { ui, get, drag } = render();
  await drag("speech", 1);
  await get("speech").trigger("pointercancel");
  await get("speech").trigger("change");
  await drag("width", 130);
  await ui.setProps({ disabled: true });
  await ui.setProps({ disabled: false });
  await get("width").trigger("change");
  await drag("g10.0", 3);
  await ui.setProps({ snapshot: { ...snapshot(), epoch: 2 } });
  await get("g10.0").trigger("change");
  const s = snapshot();
  delete s.params["g10.2"];
  await ui.setProps({ snapshot: { ...s, emergency: true } });
  expect(ui.findAll("input:not(:disabled),button:not(:disabled)")).toHaveLength(0);
  expect(ui.findAll('[aria-orientation="vertical"]')).toHaveLength(9);
  expect(ui.emitted("edit")).toBeUndefined();
});
