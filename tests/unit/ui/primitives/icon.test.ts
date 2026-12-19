// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import Icon, { type IconName } from "../../../../src/ui/primitives/Icon.vue";

const NAMES: readonly IconName[] = [
  "play",
  "pause",
  "stop",
  "loop",
  "undo",
  "redo",
  "import",
  "export",
  "settings",
  "help",
  "chevron-up",
  "chevron-down",
  "chevron-left",
  "chevron-right",
  "plus",
  "minus",
  "reset",
  "zoom-in",
  "zoom-out",
  "fit",
  "eye",
  "agent",
  "bypass",
  "lock",
  "check",
  "close",
  "warning",
  "info",
  "search",
  "folder",
  "file",
  "wave",
  "spectrum",
  "sliders",
  "more",
];

describe("Icon", () => {
  it("无 label 时对读屏隐藏", () => {
    const wrapper = mount(Icon, { props: { name: "play" } });
    const svg = wrapper.get("svg");
    expect(svg.attributes("aria-hidden")).toBe("true");
    expect(svg.attributes("role")).toBeUndefined();
    expect(svg.attributes("width")).toBe("16");
    expect(svg.attributes("viewBox")).toBe("0 0 16 16");
  });

  it("有 label 时作为图片暴露", () => {
    const wrapper = mount(Icon, { props: { name: "settings", size: 20, label: "设置" } });
    const svg = wrapper.get("svg");
    expect(svg.attributes("role")).toBe("img");
    expect(svg.attributes("aria-label")).toBe("设置");
    expect(svg.attributes("aria-hidden")).toBeUndefined();
    expect(svg.attributes("width")).toBe("20");
    expect(svg.attributes("height")).toBe("20");
  });

  it("全部图标名都能渲染非空路径", () => {
    for (const name of NAMES) {
      const wrapper = mount(Icon, { props: { name } });
      const path = wrapper.get("path");
      expect((path.attributes("d") ?? "").length, name).toBeGreaterThan(0);
    }
  });

  it("实心图标用填充，线性图标用描边", () => {
    const filled = mount(Icon, { props: { name: "play" } }).get("path");
    expect(filled.attributes("fill")).toBe("currentColor");
    expect(filled.attributes("stroke")).toBe("none");
    const stroked = mount(Icon, { props: { name: "check" } }).get("path");
    expect(stroked.attributes("fill")).toBe("none");
    expect(stroked.attributes("stroke")).toBe("currentColor");
    expect(stroked.attributes("stroke-width")).toBe("1.5");
  });
});
