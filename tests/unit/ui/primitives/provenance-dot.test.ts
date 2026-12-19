// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ProvenanceDot from "../../../../src/ui/primitives/ProvenanceDot.vue";

describe("ProvenanceDot", () => {
  it("有理由时 title 与 aria-label 都是来源：理由", () => {
    const wrapper = mount(ProvenanceDot, {
      props: { source: "model", reason: "按目标响度推导", label: "目标响度" },
    });
    const dot = wrapper.get("span");
    expect(dot.attributes("title")).toBe("来源：按目标响度推导");
    expect(dot.attributes("aria-label")).toBe("来源：按目标响度推导");
    expect(dot.attributes("role")).toBe("img");
    expect(dot.classes()).toContain("al-provenance-dot");
    expect(dot.classes()).toContain("al-provenance-dot--model");
    expect(dot.text()).toBe("");
    wrapper.unmount();
  });

  it("没有理由时回退到默认", () => {
    const missing = mount(ProvenanceDot, { props: { source: "default", label: "目标响度" } });
    expect(missing.get("span").attributes("title")).toBe("来源：默认");
    expect(missing.get("span").attributes("aria-label")).toBe("来源：默认");
    missing.unmount();

    const empty = mount(ProvenanceDot, { props: { source: "default", reason: "", label: "目标响度" } });
    expect(empty.get("span").attributes("title")).toBe("来源：默认");
    empty.unmount();
  });

  it("四种来源各有一个类名且互不串用", () => {
    const sources = ["default", "derived", "model", "user"] as const;
    for (const source of sources) {
      const wrapper = mount(ProvenanceDot, { props: { source, label: "参数" } });
      const classes = wrapper.get("span").classes();
      expect(classes).toContain(`al-provenance-dot--${source}`);
      for (const other of sources.filter((entry) => entry !== source)) {
        expect(classes).not.toContain(`al-provenance-dot--${other}`);
      }
      wrapper.unmount();
    }
  });
});
