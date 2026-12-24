// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import AlertHistory from "../../../src/ui/live/AlertHistory.vue";
import { Analyzer } from "../../../src/core/live/analysis";
import { bufferPacket } from "../../../src/core/live/mix";

it("单包多区间可翻页，过期读数保留历史并按原帧定位", async () => {
  const a = new Analyzer(48000);
  const p = { ...bufferPacket(), frame: 123, n: 960, mask: 1 };
  for (let i = 0; i < 13; i++) p.block.fill(1, i * 6, i * 6 + 3);
  const reading = a.push(p);
  expect(reading.added).toHaveLength(13);
  expect(reading.added.filter((x) => x.notify)).toHaveLength(1);
  const wrapper = mount(AlertHistory, { props: { reading } });
  expect(wrapper.text()).toContain("警报历史 · 13");
  await wrapper.setProps({ reading: null });
  expect(wrapper.text()).toContain("无数据");
  await wrapper.findAll("button").at(-1)!.trigger("click");
  await wrapper.get("li button").trigger("click");
  expect(wrapper.emitted("locate")).toEqual([["123"]]);
  wrapper.unmount();
});
