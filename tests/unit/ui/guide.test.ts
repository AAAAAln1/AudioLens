// @vitest-environment jsdom
/**
 * 小白层：步骤提示、模块讲解、术语表、新手引导、QuickStart 与意图 chips。
 */
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { BUILT_IN_PRESETS } from "../../../src/core/params/builtin-presets";
import type { ParamModule } from "../../../src/core/params/types";
import IntentInput from "../../../src/ui/components/IntentInput.vue";
import PresetGallery from "../../../src/ui/components/PresetGallery.vue";
import GlossaryList from "../../../src/ui/guide/GlossaryList.vue";
import GlossaryTerm, { type GlossaryKey } from "../../../src/ui/guide/GlossaryTerm.vue";
import GuideTour from "../../../src/ui/guide/GuideTour.vue";
import ModuleExplainer from "../../../src/ui/guide/ModuleExplainer.vue";
import StepHint from "../../../src/ui/guide/StepHint.vue";
import { GUIDE_TOUR_STEPS, useGuideTour } from "../../../src/ui/guide/useGuideTour";
import { hasMessage, t } from "../../../src/ui/i18n/zh-CN";

/** 15 个模块（与 05 §5 表格一致，不含 diagnosis / global / reference / expert）。 */
const MODULES: readonly ParamModule[] = [
  "eq",
  "dynamics",
  "loudness",
  "peak",
  "filter",
  "output",
  "dynamicEq",
  "deEsser",
  "transient",
  "saturation",
  "stereo",
  "denoise",
  "dereverb",
  "sections",
  "automation",
];

/** 10 个术语。 */
const TERMS: readonly GlossaryKey[] = [
  "lufs",
  "truePeak",
  "sibilance",
  "noiseFloor",
  "reverb",
  "dynamics",
  "eq",
  "clipping",
  "compression",
  "stereoWidth",
];

/** 四段小标题键。 */
const SECTIONS: readonly string[] = ["what", "when", "how", "tip"];

/** 7 步引导的全部锚点。 */
const ANCHOR_MARKUP = [
  '<div class="drop-zone"></div>',
  '<div class="diagnosis-summary"></div>',
  '<button data-testid="preset-apply-general-enhance"></button>',
  '<div data-tour="l1-strip"></div>',
  '<section class="module-unit"></section>',
  '<button data-tour="ab-switch"></button>',
  '<div data-tour="agent-zone"></div>',
].join("");

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

/**
 * 按文本查找按钮。
 *
 * @param root 查询根节点
 * @param label 文本
 * @returns 按钮元素
 */
function buttonByText(root: ParentNode, label: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === label);
}

describe("StepHint", () => {
  const cases: readonly {
    view: "import" | "diagnosis" | "parameter" | "verify" | "workspace";
    mode: "simple" | "pro";
    key: string;
  }[] = [
    { view: "import", mode: "simple", key: "guide.hint.import" },
    { view: "diagnosis", mode: "simple", key: "guide.hint.diagnosis" },
    { view: "parameter", mode: "simple", key: "guide.hint.parameter.simple" },
    { view: "parameter", mode: "pro", key: "guide.hint.parameter.pro" },
    { view: "verify", mode: "simple", key: "guide.hint.verify" },
    { view: "workspace", mode: "pro", key: "guide.hint.workspace" },
  ];

  it.each(cases)("$view（$mode）显示对应文案", ({ view, mode, key }) => {
    const wrapper = mount(StepHint, { props: { view, mode, dismissed: [] } });
    expect(wrapper.get(".guide-hint").attributes("data-hint-id")).toBe(key);
    expect(wrapper.text()).toContain(t(key));
  });

  it("关闭派发 id 且 dismissed 命中后不再渲染", async () => {
    const wrapper = mount(StepHint, { props: { view: "import", mode: "simple", dismissed: [] } });
    await wrapper.get(`[aria-label="${t("guide.hint.close")}"]`).trigger("click");
    expect(wrapper.emitted("dismiss")?.[0]).toEqual(["guide.hint.import"]);

    const hidden = mount(StepHint, { props: { view: "import", mode: "simple", dismissed: ["guide.hint.import"] } });
    expect(hidden.find(".guide-hint").exists()).toBe(false);
  });
});

describe("ModuleExplainer", () => {
  it("15 个模块的四段文案键全部存在且非空", () => {
    for (const module of MODULES) {
      for (const section of SECTIONS) {
        const key = `guide.module.${module}.${section}`;
        expect(hasMessage(key), key).toBe(true);
        expect(t(key).trim().length, key).toBeGreaterThan(0);
      }
    }
    expect(hasMessage("guide.expert.clipThreshold")).toBe(true);
    expect(hasMessage("guide.expert.mode")).toBe(true);
  });

  it("15 个模块逐个打开都渲染四段小标题与正文", async () => {
    for (const module of MODULES) {
      const wrapper = mount(ModuleExplainer, { props: { open: true, module }, attachTo: document.body });
      await flushPromises();
      const text = document.body.textContent ?? "";
      expect(text).toContain(t(`parameter.module.${module}`, module));
      expect(text).toContain(t(`guide.module.${module}.what`));
      for (const section of SECTIONS) {
        expect(text, `${module}.${section}`).toContain(t(`guide.module.${module}.${section}`));
      }
      expect(text).toContain(t("guide.explainer.confirm"));
      wrapper.unmount();
      document.body.innerHTML = "";
    }
  });

  it("勾选不再自动提示后点「知道了」派发 dismiss-auto", async () => {
    const wrapper = mount(ModuleExplainer, { props: { open: true, module: "eq" }, attachTo: document.body });
    await flushPromises();
    const toggle = document.querySelector<HTMLElement>('[role="switch"]');
    expect(toggle).not.toBeNull();
    toggle?.click();
    await flushPromises();
    const confirm = buttonByText(document.body, t("guide.explainer.confirm"));
    expect(confirm).toBeDefined();
    confirm?.click();
    await flushPromises();
    expect(wrapper.emitted("dismiss-auto")?.[0]).toEqual(["eq"]);
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });

  it("未勾选时只关闭，不派发 dismiss-auto", async () => {
    const wrapper = mount(ModuleExplainer, { props: { open: true, module: "denoise" }, attachTo: document.body });
    await flushPromises();
    buttonByText(document.body, t("guide.explainer.confirm"))?.click();
    await flushPromises();
    expect(wrapper.emitted("dismiss-auto")).toBeUndefined();
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });
});

describe("术语表", () => {
  it("10 个术语的名称与解释都非空", () => {
    for (const term of TERMS) {
      expect(hasMessage(`glossary.${term}`), term).toBe(true);
      expect(t(`glossary.${term}`).trim().length, term).toBeGreaterThan(0);
      expect(t(`glossary.name.${term}`).trim().length, term).toBeGreaterThan(0);
    }
  });

  it("点击展开、Esc 关闭并切换 aria-expanded", async () => {
    const wrapper = mount(GlossaryTerm, { props: { term: "lufs" }, attachTo: document.body });
    const button = wrapper.get("button.guide-term");
    expect(button.attributes("aria-expanded")).toBe("false");
    expect(button.attributes("aria-label")).toBe(t("glossary.openLabel").replace("{term}", t("glossary.name.lufs")));

    await button.trigger("click");
    expect(button.attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".guide-term__popover").text()).toBe(t("glossary.lufs"));

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(button.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find(".guide-term__popover").exists()).toBe(false);
    wrapper.unmount();
  });

  it("Enter 也能打开，再次 Enter 关闭", async () => {
    const wrapper = mount(GlossaryTerm, { props: { term: "truePeak" }, attachTo: document.body });
    const button = wrapper.get("button.guide-term");
    await button.trigger("keydown", { key: "Enter" });
    expect(button.attributes("aria-expanded")).toBe("true");
    await button.trigger("keydown", { key: "Enter" });
    expect(button.attributes("aria-expanded")).toBe("false");
    wrapper.unmount();
  });

  it("术语表对话框列出 10 条术语", async () => {
    const wrapper = mount(GlossaryList, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    expect(document.body.textContent).toContain(t("glossary.title"));
    for (const term of TERMS) {
      expect(document.body.textContent).toContain(t(`glossary.name.${term}`));
      expect(document.body.textContent).toContain(t(`glossary.${term}`));
    }
    expect(document.querySelectorAll(".guide-glossary__item")).toHaveLength(10);
    wrapper.unmount();
  });
});

describe("GuideTour", () => {
  it("7 步定义与文案键齐全", () => {
    expect(GUIDE_TOUR_STEPS).toHaveLength(7);
    for (const step of GUIDE_TOUR_STEPS) {
      expect(step.anchor.length).toBeGreaterThan(0);
      expect(t(step.titleKey).trim().length).toBeGreaterThan(0);
      expect(t(step.bodyKey).trim().length).toBeGreaterThan(0);
    }
  });

  it("逐步前进到最后一步并完成", async () => {
    document.body.innerHTML = ANCHOR_MARKUP;
    const wrapper = mount(GuideTour, { props: { open: true } });
    await flushPromises();
    expect(wrapper.text()).toContain(t("guide.tour.import.title"));
    expect(wrapper.text()).toContain(t("guide.tour.counter").replace("{current}", "1").replace("{total}", "7"));
    expect(document.querySelector(".drop-zone")?.classList.contains("guide-target")).toBe(true);

    for (let index = 1; index < GUIDE_TOUR_STEPS.length; index += 1) {
      await wrapper.get('[data-testid="guide-tour-next"]').trigger("click");
      await flushPromises();
    }
    expect(wrapper.text()).toContain(t("guide.tour.agent.title"));
    expect(wrapper.get('[data-testid="guide-tour-next"]').text()).toBe(t("guide.tour.done"));
    expect(document.querySelector('[data-tour="agent-zone"]')?.classList.contains("guide-target")).toBe(true);

    await wrapper.get('[data-testid="guide-tour-next"]').trigger("click");
    expect(wrapper.emitted("finish")).toHaveLength(1);
    expect(document.querySelector(".guide-target")).toBeNull();
    wrapper.unmount();
  });

  it("上一步在第一禁用，返回后重新启用", async () => {
    document.body.innerHTML = ANCHOR_MARKUP;
    const wrapper = mount(GuideTour, { props: { open: true } });
    await flushPromises();
    expect(wrapper.get('[data-testid="guide-tour-prev"]').attributes("aria-disabled")).toBe("true");

    await wrapper.get('[data-testid="guide-tour-next"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(t("guide.tour.diagnosis.title"));
    expect(wrapper.get('[data-testid="guide-tour-prev"]').attributes("aria-disabled")).toBeUndefined();

    await wrapper.get('[data-testid="guide-tour-prev"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(t("guide.tour.import.title"));
    wrapper.unmount();
  });

  it("跳过派发 skip，键盘 → / ← / Esc 可用", async () => {
    document.body.innerHTML = ANCHOR_MARKUP;
    const wrapper = mount(GuideTour, { props: { open: true } });
    await flushPromises();
    const bubble = wrapper.get(".guide-tour");
    await bubble.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.text()).toContain(t("guide.tour.diagnosis.title"));
    await bubble.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.text()).toContain(t("guide.tour.import.title"));
    await bubble.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("skip")).toHaveLength(1);

    await wrapper.get('[data-testid="guide-tour-skip"]').trigger("click");
    expect(wrapper.emitted("skip")).toHaveLength(2);
    wrapper.unmount();
  });

  it("缺失锚点停留当前步，目标出现后重定位，不提前结束", async () => {
    document.body.innerHTML = '<section class="module-unit"></section>';
    const w = mount(GuideTour, { props: { open: true } });
    await flushPromises();
    expect(w.text()).toContain("1/7");
    expect(w.text()).toContain(t("ink.wait"));
    await w.get("[data-testid=guide-tour-next]").trigger("click");
    expect(w.emitted("finish")).toBeUndefined();
    document.body.innerHTML = '<div class="drop-zone"></div>';
    await flushPromises();
    expect(document.querySelector(".drop-zone.guide-target")).toBeTruthy();
    expect(w.text()).toContain(t("guide.tour.import.body"));
    w.unmount();
    document.body.innerHTML = "";
    const empty = mount(GuideTour, { props: { open: true } });
    await flushPromises();
    expect(empty.emitted("finish")).toBeUndefined();
    expect(empty.text()).toContain("1/7");
    empty.unmount();
  });
  it("打开时聚焦主按钮，关闭后移除高亮并归还焦点", async () => {
    document.body.innerHTML = ANCHOR_MARKUP;
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const wrapper = mount(GuideTour, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("guide-tour-next");
    const target = document.querySelector(".drop-zone");
    expect(target?.classList.contains("guide-target")).toBe(true);

    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(target?.classList.contains("guide-target")).toBe(false);
    expect(document.activeElement).toBe(opener);
    wrapper.unmount();
  });
});

describe("useGuideTour", () => {
  it("未完成时 notifyAudioReady 延迟 800ms 打开", () => {
    vi.useFakeTimers();
    const tourDone = ref<boolean>(false);
    const markTourDone = vi.fn();
    const tour = useGuideTour({ tourDone, markTourDone });
    tour.notifyAudioReady();
    expect(tour.open.value).toBe(false);
    vi.advanceTimersByTime(799);
    expect(tour.open.value).toBe(false);
    vi.advanceTimersByTime(1);
    expect(tour.open.value).toBe(true);
    expect(markTourDone).not.toHaveBeenCalled();
  });

  it("已完成时不再自动打开，start 忽略标记，finish / skip 关闭并标记完成", () => {
    vi.useFakeTimers();
    const tourDone = ref<boolean>(true);
    const markTourDone = vi.fn();
    const tour = useGuideTour({ tourDone, markTourDone });
    tour.notifyAudioReady();
    vi.advanceTimersByTime(800);
    expect(tour.open.value).toBe(false);

    tour.start();
    expect(tour.open.value).toBe(true);
    tour.finish();
    expect(tour.open.value).toBe(false);
    expect(markTourDone).toHaveBeenCalledTimes(1);

    tour.start();
    tour.skip();
    expect(tour.open.value).toBe(false);
    expect(markTourDone).toHaveBeenCalledTimes(2);
  });
});

describe("QuickStart（PresetGallery）", () => {
  it("主按钮为 lg primary 并派发 general-enhance", async () => {
    const wrapper = mount(PresetGallery, {
      props: {
        presets: BUILT_IN_PRESETS,
        intensity: "standard",
        activeId: null,
        busy: false,
        resultSummary: null,
        undoAvailable: false,
      },
    });
    expect(wrapper.find('[data-testid="preset-gallery"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid^="preset-card-"]')).toHaveLength(BUILT_IN_PRESETS.length);
    const primary = wrapper.get('[data-testid="preset-apply-general-enhance"]');
    expect(primary.text()).toBe(t("preset.oneClick"));
    expect(primary.classes()).toContain("al-button--lg");
    expect(primary.classes()).toContain("al-button--primary");
    await primary.trigger("click");
    expect(wrapper.emitted("apply")?.[0]).toEqual(["general-enhance", "standard"]);
  });

  it("选预设和强度仅更新草稿，确认后提交一次", async () => {
    const wrapper = mount(PresetGallery, {
      props: {
        presets: BUILT_IN_PRESETS,
        intensity: "standard",
        activeId: null,
        busy: false,
        resultSummary: null,
        undoAvailable: false,
      },
    });
    expect(wrapper.get('[role="radiogroup"]')).toBeDefined();
    await wrapper.get('[data-testid="preset-card-podcast"]').trigger("click");
    expect(wrapper.get('[data-testid="preset-card-podcast"]').attributes("aria-pressed")).toBe("true");
    const strong = wrapper.findAll('[role="radio"]').find((entry) => entry.text() === t("preset.intensity.strong"));
    expect(strong).toBeDefined();
    await strong?.trigger("click");
    expect(wrapper.emitted("apply")).toBeUndefined();
    expect(wrapper.get(".preset-gallery__choice").text()).toContain("播客 · 强档");
    await wrapper.get('[data-testid="preset-apply-general-enhance"]').trigger("click");
    expect(wrapper.emitted("apply")).toEqual([["podcast", "strong"]]);
  });

  it("结果条为 live region 且可撤销，无结果时整条隐藏", async () => {
    const wrapper = mount(PresetGallery, {
      props: {
        presets: BUILT_IN_PRESETS,
        intensity: "light",
        activeId: "general-enhance",
        busy: false,
        resultSummary: "已应用「通用音质增强」· 标准强度",
        undoAvailable: true,
      },
    });
    const result = wrapper.get('[data-testid="preset-result"]');
    expect(result.attributes("role")).toBe("status");
    expect(result.attributes("aria-live")).toBe("polite");
    expect(result.text()).toContain("已应用「通用音质增强」");
    await wrapper.get('[data-testid="preset-undo"]').trigger("click");
    expect(wrapper.emitted("undo")).toHaveLength(1);

    const hidden = mount(PresetGallery, {
      props: {
        presets: BUILT_IN_PRESETS,
        intensity: "standard",
        activeId: null,
        busy: false,
        resultSummary: null,
        undoAvailable: false,
      },
    });
    expect(hidden.find('[data-testid="preset-result"]').exists()).toBe(false);
  });

  it("返回参数页选中上一次预设，处理中全部禁用", async () => {
    const wrapper = mount(PresetGallery, {
      props: {
        presets: BUILT_IN_PRESETS,
        intensity: "standard",
        activeId: "vocal-clarity",
        busy: false,
        resultSummary: null,
        undoAvailable: false,
      },
    });
    const card = wrapper.get('[data-testid="preset-card-vocal-clarity"]');
    expect(card.attributes("aria-pressed")).toBe("true");
    expect(card.attributes("disabled")).toBeUndefined();

    const busy = mount(PresetGallery, {
      props: {
        presets: BUILT_IN_PRESETS,
        intensity: "standard",
        activeId: null,
        busy: true,
        resultSummary: null,
        undoAvailable: false,
      },
    });
    expect(busy.get('[data-testid="preset-apply-general-enhance"]').attributes("aria-busy")).toBe("true");
    expect(busy.get('[data-testid="preset-card-vocal-clarity"]').attributes("disabled")).toBeDefined();
    const radios = busy.findAll('[role="radio"]');
    expect(radios.every((entry) => entry.attributes("aria-disabled") === "true")).toBe(true);
  });
});

describe("IntentInput", () => {
  it("保留输入框契约并渲染 5 个 chips", () => {
    const wrapper = mount(IntentInput, { props: { modelValue: "" } });
    const textarea = wrapper.get("textarea");
    expect(textarea.attributes("id")).toBe("intent-input-text");
    expect(textarea.attributes("aria-describedby")).toBe("intent-input-note");
    const chips = wrapper.findAll(".intent-input__chips button");
    expect(chips).toHaveLength(5);
    for (const id of ["clearer", "harsh", "quiet", "noise", "reverb"]) {
      expect(wrapper.find(`[data-testid="intent-chip-${id}"]`).exists(), id).toBe(true);
    }
    expect(chips[0]?.attributes("aria-label")).toBe(t("intent.chipFill").replace("{text}", t("intent.chip.clearer")));
  });

  it("点击 chip 只填入并聚焦，不派发 generate", async () => {
    const wrapper = mount(IntentInput, { props: { modelValue: "" }, attachTo: document.body });
    await wrapper.get('[data-testid="intent-chip-clearer"]').trigger("click");
    expect((wrapper.get("textarea").element as HTMLTextAreaElement).value).toBe(t("intent.chip.clearer"));
    expect(wrapper.emitted("generate")).toBeUndefined();
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([t("intent.chip.clearer")]);
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get("textarea").element);

    await wrapper.get(".intent-input__row button").trigger("click");
    expect(wrapper.emitted("generate")).toHaveLength(1);
    wrapper.unmount();
  });
});
