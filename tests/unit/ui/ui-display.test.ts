// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { MESSAGE_TEXT } from "../../../src/core/diagnose/messageKeys";
import { DIAGNOSIS_CODES } from "../../../src/core/diagnose/types";
import type { DiagnosisReport } from "../../../src/core/diagnose/types";
import { hasMessage, messages, t } from "../../../src/ui/i18n/zh-CN";
import { bandMarker, diagnosticBand, freqRatio } from "../../../src/ui/display/diagnostic-band";
import DiagnosisSummary from "../../../src/ui/components/DiagnosisSummary.vue";
import ErrorBanner from "../../../src/ui/components/ErrorBanner.vue";
import ExportPanel from "../../../src/ui/components/ExportPanel.vue";
import FindingGroup from "../../../src/ui/components/FindingGroup.vue";
import IntentInput from "../../../src/ui/components/IntentInput.vue";
import MetricTable from "../../../src/ui/components/MetricTable.vue";
import ModuleAccordion from "../../../src/ui/components/ModuleAccordion.vue";
import PrivacyNotice from "../../../src/ui/components/PrivacyNotice.vue";
import ProgressOverlay from "../../../src/ui/components/ProgressOverlay.vue";
import ProvenanceBadge from "../../../src/ui/components/ProvenanceBadge.vue";
import StepIndicator from "../../../src/ui/components/StepIndicator.vue";
import StatusPill from "../../../src/ui/primitives/StatusPill.vue";

const report: DiagnosisReport = {
  schemaVersion: 1,
  findings: [
    {
      code: "TONE_MUD",
      severity: "warning",
      repairability: "repairable",
      metricName: "mudDb",
      measuredValue: 8.25,
      threshold: 6,
      unit: "dB",
      messageKey: "diagnosis.TONE_MUD.title",
      suggestedOrder: 2,
    },
  ],
  repairableCount: 1,
  irreversibleCount: 0,
  unrepairableCount: 0,
  recommendedOrder: ["TONE_MUD"],
  summaryCode: "REPAIRABLE",
};

describe("i18n", () => {
  it("包含首屏与四步文案", () => {
    expect(t("app.title")).toBe("声镜 · 音频听诊台");
    expect(t("app.subtitle")).toBe("先告诉你哪里坏了，再帮你修。");
    expect(t("import.sample.promo")).toBe("AudioLens 宣传片");
    expect(t("step.verify")).toBe("对比导出");
    expect(t("parameter.apply")).toBe("应用并生成");
  });

  it("覆盖全部诊断码", () => {
    for (const code of DIAGNOSIS_CODES) {
      expect(hasMessage(`diagnosis.${code}.title`)).toBe(true);
      expect(hasMessage(`diagnosis.${code}.detail`)).toBe(true);
      expect(t(`diagnosis.${code}.title`)).toBe(MESSAGE_TEXT[code].title);
    }
    expect(Object.keys(messages()).length).toBeGreaterThan(100);
  });

  it("未知键回退", () => {
    expect(t("unknown.key")).toBe("unknown.key");
    expect(t("unknown.key", "回退")).toBe("回退");
    expect(hasMessage("unknown.key")).toBe(false);
  });
});

describe("基础展示组件", () => {
  it("PrivacyNotice 显示隐私声明", () => {
    const wrapper = mount(PrivacyNotice);
    expect(wrapper.text()).toContain("全部在本机处理，文件不会上传。");
  });

  it("ProvenanceBadge 显示四种来源与理由", () => {
    const sources = ["default", "derived", "model", "user"] as const;
    for (const source of sources) {
      const wrapper = mount(ProvenanceBadge, { props: { source, reason: source === "model" ? "测量推导" : null } });
      expect(wrapper.text()).toBe(t(`source.${source}`));
      if (source === "model") {
        expect(wrapper.attributes("title")).toContain("测量推导");
      }
    }
  });

  it("StepIndicator 标记当前步骤", () => {
    const wrapper = mount(StepIndicator, { props: { current: 2 } });
    const current = wrapper.findAll('[aria-current="step"]');
    expect(current).toHaveLength(1);
    expect(current[0]?.text()).toContain("诊断");
    expect(wrapper.find(".step-indicator__item--completed").text()).toContain("导入");
  });

  it("StepIndicator 已挂载到上下文条并可渲染四步", () => {
    const wrapper = mount(StepIndicator, { props: { current: 1 } });
    expect(wrapper.get('nav[aria-label="步骤"]').findAll("li")).toHaveLength(4);
  });

  it("StatusPill 输出五种变体并保留旧徽章类名", () => {
    const legacy: readonly (readonly [variant: "ok" | "warn" | "error", className: string])[] = [
      ["ok", "badge--pass"],
      ["warn", "badge--warn"],
      ["error", "badge--fail"],
    ];
    for (const [variant, className] of legacy) {
      const wrapper = mount(StatusPill, { props: { variant } });
      expect(wrapper.classes()).toContain("al-pill");
      expect(wrapper.find(`.${className}`).exists()).toBe(true);
      wrapper.unmount();
    }
    const info = mount(StatusPill, { props: { variant: "info" } });
    expect(info.classes()).toContain("al-pill--info");
    expect(info.find(".badge").exists()).toBe(false);
    info.unmount();
    const neutral = mount(StatusPill, { props: { variant: "neutral" } });
    expect(neutral.classes()).toContain("al-pill--neutral");
    neutral.unmount();
  });

  it("ErrorBanner 映射错误码并可关闭", async () => {
    const empty = mount(ErrorBanner, { props: { error: null } });
    expect(empty.find('[role="alert"]').exists()).toBe(false);
    const wrapper = mount(ErrorBanner, {
      props: { error: { code: "UNSUPPORTED_FORMAT", message: "格式不支持" } },
    });
    expect(wrapper.text()).toContain("不支持的文件格式");
    expect(wrapper.text()).toContain("格式不支持");
    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("dismiss")).toHaveLength(1);
  });

  it("ProgressOverlay 计算百分比并支持取消", async () => {
    const wrapper = mount(ProgressOverlay, {
      props: { progress: { stageName: "闭环 EQ", completedStages: 7, totalStages: 13 }, cancellable: true },
    });
    expect(wrapper.text()).toContain("7 / 13");
    expect(wrapper.find('[role="progressbar"]').attributes("aria-valuenow")).toBe("54");
    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });

  it("ModuleAccordion 默认折叠并可展开", async () => {
    const wrapper = mount(ModuleAccordion, {
      props: { title: "均衡" },
      slots: { default: '<p class="slot-content">内容</p>' },
    });
    const button = wrapper.find("button");
    expect(button.attributes("aria-expanded")).toBe("false");
    const panel = wrapper.find('[role="region"]');
    expect((panel.element as HTMLElement).style.display).toBe("none");
    await button.trigger("click");
    expect(button.attributes("aria-expanded")).toBe("true");
    expect((panel.element as HTMLElement).style.display).toBe("");
    expect(wrapper.text()).toContain("内容");
  });
});

describe("数据展示组件", () => {
  it("频段坐标匹配实际热图，缺少证据时不标记", () => {
    const band = diagnosticBand(report);
    if (!band) throw new Error("诊断缺少低中频范围");
    expect(band.label).toBe("150–400 Hz");
    expect(bandMarker(band, 128, 48000, true)?.style.height).toBeDefined();
    expect(bandMarker(band, 128, 48000, false)).toBeNull();
    expect(bandMarker(band, 128, 640, true)).toBeNull();
    expect(freqRatio(200, 20000, true)).toBeCloseTo(1 / 3);
    expect(freqRatio(200, 20000, false)).toBeCloseTo(0.01);
    expect(freqRatio(200, 20, true)).toBe(0);
    expect(diagnosticBand(null)).toBeNull();
    expect(diagnosticBand({ findings: [] })).toBeNull();
    expect(
      diagnosticBand({ findings: report.findings.map((item) => ({ ...item, code: "ARTIFACT_CLIPPING" })) }),
    ).toBeNull();
  });

  it("诊断摘要忽略动态正常等信息项，标题与彩条取自同一组诊断数据", () => {
    const finding = report.findings[0];
    if (!finding) throw new Error("诊断夹具缺失");
    const diagnosis: DiagnosisReport = {
      ...report,
      findings: [{ ...finding, code: "DYNAMIC_OK", severity: "info", repairability: "none" }, finding],
    };
    const wrapper = mount(DiagnosisSummary, { props: { diagnosis } });
    expect(wrapper.get("h2").text()).toContain("低中频偏重");
    expect(wrapper.get(".diagnosis-summary__total").text()).toBe("共 1 项");
    expect(wrapper.get(".diagnosis-summary__distribution i").attributes("style")).toContain("flex-grow: 1");
  });

  it("DiagnosisSummary 显示汇总与计数", () => {
    const wrapper = mount(DiagnosisSummary, { props: { diagnosis: report } });
    expect(wrapper.text()).toContain("存在可修复问题");
    expect(wrapper.findAll(".diagnosis-summary__count").map((item) => item.text())).toEqual([
      "可修复 1",
      "不可逆损伤 0",
      "暂不支持 0",
    ]);
  });

  it("MetricTable 单值模式", () => {
    const wrapper = mount(MetricTable, {
      props: {
        title: "关键指标",
        rows: [
          { key: "lufs", label: "综合响度", before: -16.04, unit: "LUFS" },
          { key: "hf", label: "高频上限", before: 16000, unit: "Hz" },
        ],
      },
    });
    const text = wrapper.text();
    expect(text).toContain("综合响度");
    expect(text).toContain("-16.0");
    expect(text).toContain("16000");
    expect(text).not.toContain("处理前");
  });

  it("MetricTable 对比模式显示变化与文字状态", () => {
    const wrapper = mount(MetricTable, {
      props: {
        title: "指标变化",
        rows: [
          { key: "lufs", label: "综合响度", before: -18, after: -16, delta: 2, unit: "LUFS", status: "pass" },
          { key: "harsh", label: "高频刺耳", before: 6, after: 7, delta: 1, unit: "dB", status: "fail" },
        ],
      },
    });
    const text = wrapper.text();
    expect(text).toContain("处理前");
    expect(text).toContain("+2.0");
    expect(text).toContain("通过");
    expect(text).toContain("未通过");
    expect(wrapper.findAll(".badge--fail")).toHaveLength(1);
  });

  it("FindingGroup 渲染发现项与空态", () => {
    const wrapper = mount(FindingGroup, {
      props: { kind: "repairable", title: "可修", findings: report.findings },
    });
    expect(wrapper.text()).toContain("低中频堆积");
    expect(wrapper.text()).toContain("实测 8.25 dB");
    expect(wrapper.text()).toContain("阈值 6.00 dB");
    expect(wrapper.text()).toContain("警告");
    const empty = mount(FindingGroup, { props: { kind: "irreversible", title: "不可逆", findings: [] } });
    expect(empty.text()).toContain("暂无");
  });

  it("ExportPanel 触发两种导出", async () => {
    const wrapper = mount(ExportPanel, { props: { fileName: "课堂录音" } });
    expect(wrapper.text()).toContain("课堂录音-audiolens.wav");
    expect(wrapper.text()).toContain("课堂录音-params.json");
    const buttons = wrapper.findAll("button");
    await buttons[0]?.trigger("click");
    await buttons[1]?.trigger("click");
    expect(wrapper.emitted("export-wav")).toHaveLength(1);
    expect(wrapper.emitted("export-params")).toHaveLength(1);
  });

  it("IntentInput 更新文本并触发生成", async () => {
    const wrapper = mount(IntentInput, { props: { modelValue: "" } });
    const textarea = wrapper.find("textarea");
    await textarea.setValue("让声音更清晰");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["让声音更清晰"]);
    const generate = wrapper.findAll("button").find((button) => button.text() === t("parameter.generate"));
    await generate?.trigger("click");
    expect(wrapper.emitted("generate")).toHaveLength(1);
  });

  it("IntentInput 生成中禁用按钮并可取消", async () => {
    const wrapper = mount(IntentInput, { props: { modelValue: "x", busy: true } });
    const buttons = wrapper.findAll("button");
    const generate = buttons.find((button) => button.text() === t("parameter.generating"));
    expect(generate?.attributes("disabled")).toBeDefined();
    expect(wrapper.text()).toContain("生成中");
    const cancel = buttons.find((button) => button.text() === t("parameter.cancelGenerating"));
    expect(cancel?.text()).toContain("取消生成");
    await cancel?.trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });
});
