// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { defaults } from "../../../src/core/live/parameters";
import LiveRack from "../../../src/ui/live/LiveRack.vue";
import ParameterRack from "../../../src/ui/live/ParameterRack.vue";
import { liveText } from "../../../src/ui/i18n/catalog/live";

enableAutoUnmount(afterEach);
const props = { values: defaults(), rate: 48000, disabled: false };

describe("LiveRack", () => {
  it("按用途各渲染一次原面板的 35 项，全部可编辑并可统一禁用", async () => {
    const ui = mount(LiveRack, { props });
    const groups = [
      "input.gainDb level pan mute solo",
      "hpfOn hpf gateOn gate noise essOn ess",
      "compOn threshold ratio attack release makeup",
      "speech bass treble width auto target",
      "side duck duckThreshold duckDepth duckAttack hold duckRelease",
      "pre send0 send1 send2",
    ];
    expect(ui.findAllComponents(ParameterRack).map((rack) => rack.props("ids").join(" "))).toEqual(groups);
    const rows = ui.findAll(".lv-rack__row");
    expect(rows).toHaveLength(35);
    for (const row of rows) {
      const slider = row.find("input");
      if (slider.exists()) await slider.setValue(slider.element.max);
      else await row.get("button[aria-pressed]").trigger("click");
    }
    const keys = ui.emitted<[Record<string, number>]>("edit")?.flatMap(([patch]) => Object.keys(patch));
    expect(keys?.sort()).toEqual(groups.join(" ").split(" ").sort());
    await ui.setProps({ disabled: true });
    expect(ui.findAll("input:enabled, button:enabled")).toHaveLength(0);
  });

  it("拖动仅预览，释放提交，图标复位保留可访问名称和默认值", async () => {
    const ui = mount(LiveRack, { props });
    const pan = ui.get<HTMLInputElement>('[data-testid="live-pan"]');
    const reset = ui.get(`button[aria-label="${liveText.reset}声像"]`);
    expect(reset.attributes("title")).toBe(reset.attributes("aria-label"));
    expect(reset.find("svg").exists()).toBe(true);
    expect(reset.attributes("disabled")).toBeDefined();
    expect(pan.element.style.getPropertyValue("--position")).toBe("50%");
    pan.element.value = "0.5";
    await pan.trigger("input");
    expect(pan.element.style.getPropertyValue("--position")).toBe("75%");
    expect(ui.emitted("edit")).toBeUndefined();
    await pan.trigger("change");
    await ui.setProps({ values: { ...props.values, pan: 0.5 } });
    await reset.trigger("click");
    expect(ui.emitted("edit")).toEqual([[{ pan: 0.5 }], [{ pan: 0 }]]);
  });

  it("共用的频率滑杆按采样率上限更新进度", async () => {
    const ui = mount(ParameterRack, { props: { ...props, ids: ["p0.hz"], values: { "p0.hz": 7210 } } });
    const input = ui.get("input").element;
    expect(input.max).toBe("20000");
    await ui.setProps({ rate: 32000 });
    expect(input.max).toBe("14400");
    expect(input.style.getPropertyValue("--position")).toBe("50%");
  });
});
