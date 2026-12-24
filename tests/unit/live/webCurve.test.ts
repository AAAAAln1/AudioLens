// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { filters, frequencies, response, type Patch } from "../../../src/core/live/parameters";
import WebCurve from "../../../src/ui/live/WebCurve.vue";
import { webText as w } from "../../../src/ui/live/webText";

enableAutoUnmount(afterEach);

function setup(params: Patch = {}, rate = 48000, disabled = false) {
  const gesture = { begin: vi.fn(), preview: vi.fn(), finish: vi.fn(async () => true) };
  const ui = mount(WebCurve, { props: { params, rate, disabled, gesture } });
  return { ui, gesture };
}

it.each([
  [0, false],
  [Number.NaN, false],
  [48000, true],
] as const)("不可用时只显示十段刻度和接入提示 %s / %s", (rate, disabled) => {
  const { ui } = setup({ graphic31: 1 }, rate, disabled);
  expect(ui.findAll(".web-curve__tick")).toHaveLength(10);
  expect(ui.text()).toContain(w.eqDisabled);
  expect(ui.find("polyline, polygon, [data-band], [role=slider]").exists()).toBe(false);
  expect(ui.text()).not.toMatch(/NaN|Infinity|dB/);
});

it("低采样率按可用频段绘制滤波器合成频响，填充与曲线逐点一致", () => {
  const params = { bass: 2, "g10.4": -4 };
  const rate = 8000;
  const { ui } = setup(params, rate);
  expect(ui.findAll("[data-band]")).toHaveLength(7);
  const line = ui.get("polyline").attributes("points")!;
  const band = filters(params, rate);
  expect(line.split(" ").map((pair) => Number(pair.split(",")[1]))).toEqual(
    frequencies(rate).map((f) => 70 - response(band, f, rate) * 3),
  );
  expect(ui.get("polygon").attributes("points")).toBe(`12,140 ${line} 588,140`);
  expect(ui.get(".web-curve__hit").attributes("r")).toBe("24");
  expect(ui.get(".web-curve__axis").text()).toBe("低音人声高音");
});

it("31 段逐点聚焦，方向键按 0.1 dB 提交，达到上限后不产生空事务", async () => {
  const { ui, gesture } = setup({ graphic31: 1, "g31.12": 11.9 });
  expect(ui.findAll('[role=slider][tabindex="0"]')).toHaveLength(31);
  expect(ui.get(".web-curve__hit").attributes("r")).toBe("9");
  const point = ui.get('[data-band="g31.12"]');
  await point.trigger("focus");
  expect(ui.get("strong").text()).toContain("315 Hz");
  await point.trigger("keydown", { key: "ArrowUp" });
  expect(gesture.begin).toHaveBeenCalledWith({ "g31.12": 11.9 });
  expect(gesture.preview).toHaveBeenCalledWith({ "g31.12": 12 });
  expect(gesture.finish).toHaveBeenCalledWith(false);
  await flushPromises();
  await ui.setProps({ params: { graphic31: 1, "g31.12": 12 } });
  expect(point.attributes("aria-valuenow")).toBe("12");
  await point.trigger("keydown", { key: "ArrowUp" });
  expect(gesture.begin).toHaveBeenCalledTimes(1);
  await point.trigger("keydown", { key: "ArrowDown" });
  expect(gesture.preview).toHaveBeenLastCalledWith({ "g31.12": 11.9 });
});

it.each(["pointercancel", "lostpointercapture", "disabled", "unmount", "blur"])(
  "触摸通过 %s 中断时只回滚一次，忽略其他触点",
  async (reason) => {
    const { ui, gesture } = setup();
    const svg = ui.get("svg");
    const hit = ui.get(".web-curve__hit");
    await hit.trigger("pointerdown", { button: 0, pointerId: 4, pointerType: "touch" });
    await svg.trigger("lostpointercapture", { pointerId: 5 });
    await svg.trigger("pointercancel", { pointerId: 5 });
    expect(gesture.finish).not.toHaveBeenCalled();
    if (reason === "disabled") await ui.setProps({ disabled: true });
    else if (reason === "unmount") ui.unmount();
    else if (reason === "blur") window.dispatchEvent(new Event("blur"));
    else await svg.trigger(reason, { pointerId: 4 });
    await flushPromises();
    svg.element.dispatchEvent(Object.assign(new Event("pointerup"), { pointerId: 4 }));
    expect(gesture.finish).toHaveBeenCalledTimes(1);
    expect(gesture.finish).toHaveBeenCalledWith(true);
  },
);
