// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeWav } from "../../../src/core/audio/wav";
import { diagnose } from "../../../src/core/diagnose/index";
import { measure } from "../../../src/core/measure/index";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ProcessResult } from "../../../src/core/process/types";
import { buildVerifyReport } from "../../../src/core/verify/metrics-diff";
import { t } from "../../../src/ui/i18n/zh-CN";
import DiagnosisView from "../../../src/ui/views/DiagnosisView.vue";
import ImportView from "../../../src/ui/views/ImportView.vue";
import ParameterView from "../../../src/ui/views/ParameterView.vue";
import VerifyView from "../../../src/ui/views/VerifyView.vue";
import WorkspaceView from "../../../src/ui/views/WorkspaceView.vue";

const classroom = decodeWav(
  new Uint8Array(fs.readFileSync(path.resolve("tests/fixtures/input/classroom.wav"))),
).samples;
const measurement = measure(classroom, 48000);
const diagnosis = diagnose(measurement);
const verifyReport = buildVerifyReport(measurement, measurement, { targetLufs: -16, targetTruePeakDbtp: -1 });
const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => null,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterAll(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});
const processResult: ProcessResult = {
  samples: [new Float32Array(512), new Float32Array(512)],
  sampleRate: 48000,
  stages: [],
  metricsBefore: measurement,
  metricsAfter: measurement,
  warnings: [],
  deterministicFingerprint: "0000000000000000",
};
const processResultWithStages: ProcessResult = {
  ...processResult,
  stages: [
    {
      name: "闭环 EQ",
      inputPeakDb: -3,
      outputPeakDb: -3.4,
      inputLufs: -18,
      outputLufs: -16,
      inputTruePeakDbtp: -1.2,
      outputTruePeakDbtp: -1.1,
      warnings: [],
    },
  ],
};

describe("ImportView", () => {
  it("首页选文件和两种样片入口共用导入逻辑，解码中均禁用", async () => {
    const wrapper = mount(ImportView, { props: { landing: true } });
    const input = wrapper.get("#audiolens-file-input").element as HTMLInputElement;
    const click = vi.spyOn(input, "click");
    await wrapper.get(".stage-key--select").trigger("click");
    expect(click).toHaveBeenCalledTimes(1);
    await wrapper.get(".drop-zone").trigger("dragover");
    expect(wrapper.get(".start-stage__target").text()).toBe("松开即可导入");
    await wrapper.get(".drop-zone").trigger("dragleave");
    expect(wrapper.find(".start-stage__target").exists()).toBe(false);
    await wrapper.get('[data-testid="showcase"]').trigger("click");
    await wrapper.get(".stage-scene__deck").trigger("click");
    expect(wrapper.emitted("sample")).toEqual([["melodic"], ["melodic"]]);
    await wrapper.setProps({ disabled: true });
    expect(wrapper.findAll(".start-stage button:disabled")).toHaveLength(3);
    expect(input.disabled).toBe(true);
    wrapper.unmount();
  });

  it("展示音视频导入入口、样片、隐私声明与支持格式", () => {
    const wrapper = mount(ImportView);
    expect(wrapper.text()).toContain("导入音频或视频");
    expect(wrapper.text()).toContain("Melodic Dubstep");
    expect(wrapper.text()).toContain("全部在本机处理，文件不会上传。");
    expect(wrapper.text()).toContain("WAV、MP3、M4A、MP4、MOV、MKV、WebM");
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="showcase"]').exists()).toBe(true);
    expect(wrapper.find("#audiolens-file-input").exists()).toBe(true);
    expect(wrapper.find(".drop-zone").exists()).toBe(true);
  });

  it("解码中显示进度", () => {
    const wrapper = mount(ImportView, {
      props: {
        decoding: true,
        disabled: true,
        progress: { stageName: "解码", completedStages: 0, totalStages: 1 },
      },
    });
    expect(wrapper.find('[role="status"]').text()).toContain("解码");
  });
});

describe("DiagnosisView", () => {
  it("展示摘要、频谱、指标、分组与处理顺序", async () => {
    const wrapper = mount(DiagnosisView, {
      props: {
        fileName: "课堂录音.wav",
        audioInfo: { sampleRate: 48000, channels: 2, samplesPerChannel: 48000 },
        measurement,
        diagnosis,
      },
    });
    expect(wrapper.text()).toContain("课堂录音.wav");
    expect(wrapper.text()).toContain("48000 Hz");
    expect(wrapper.text()).toContain("诊断结果");
    expect(wrapper.text()).toContain("17 段频谱");
    expect(wrapper.text()).toContain("关键指标");
    expect(wrapper.text()).toContain("可修");
    expect(wrapper.text()).toContain("不可逆");
    expect(wrapper.text()).toContain("暂不支持");
    expect(wrapper.text()).toContain("处理顺序");
    expect(wrapper.findAll(".finding-group")).toHaveLength(3);
    expect(wrapper.findAll(".metric-table__table tbody tr")).toHaveLength(7);
    expect(wrapper.findAll(".spectrum-chart tbody tr")).toHaveLength(17);
    expect(wrapper.findAll(".diagnosis-view__column")).toHaveLength(2);
    const enter = wrapper.findAll("button").find((button) => button.text() === t("diagnosis.enterParams"));
    await enter?.trigger("click");
    expect(wrapper.emitted("enter-params")).toHaveLength(1);
    await wrapper.get('[data-testid="diagnosis-enhance"]').trigger("click");
    expect(wrapper.emitted("enhance")).toHaveLength(1);
  });

  it("分析中显示进度遮罩", () => {
    const wrapper = mount(DiagnosisView, {
      props: {
        analyzing: true,
        progress: { stageName: "测量", completedStages: 0, totalStages: 2 },
      },
    });
    expect(wrapper.find('[role="status"]').text()).toContain("测量");
  });
});

describe("ParameterView", () => {
  it("参数面板与主操作，不重复展示助手输入", async () => {
    const wrapper = mount(ParameterView, { props: { params: createDefaultState(), chain: "product" } });
    expect(wrapper.find("#intent-input-text").exists()).toBe(false);
    expect(wrapper.text()).toContain("应用并生成");
    await wrapper.setProps({ mode: "pro" });
    expect(wrapper.findAll("[data-param-key]")).toHaveLength(146);
    // L1 快捷旋钮条：4 个大旋钮。
    expect(wrapper.findAll('[data-tour="l1-strip"] .al-knob')).toHaveLength(4);
    // 模块机架：15 个机架单元。
    expect(wrapper.findAll(".module-unit")).toHaveLength(15);
    // 专家设置抽屉：容器与展开控制仍在 DOM 内。
    expect(wrapper.find("#parameter-l3-panel").exists()).toBe(true);
    expect(wrapper.find('[aria-controls="parameter-l3-panel"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain(t("parameter.generate"));
    const apply = wrapper.findAll("button").find((button) => button.text() === t("parameter.apply"));
    await apply?.trigger("click");
    expect(wrapper.emitted("apply")).toHaveLength(1);
    const preview = wrapper.findAll("button").find((button) => button.text() === t("parameter.preview"));
    await preview?.trigger("click");
    expect(wrapper.emitted("preview")).toHaveLength(1);
  });

  it("显示处理状态", () => {
    const wrapper = mount(ParameterView, {
      props: {
        params: createDefaultState(),
        processing: true,
        progress: { stageName: "闭环 EQ", completedStages: 6, totalStages: 13 },
      },
    });
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(true);
    expect(wrapper.find('[role="status"]').exists()).toBe(true);
  });
});

describe("VerifyView", () => {
  it("复听提示优先显示失败项，质量检查与真实导出权限分开判断", async () => {
    const report = buildVerifyReport(
      measurement,
      { ...measurement, harshDb: measurement.harshDb + 9 },
      {
        targetLufs: measurement.lufs,
        targetTruePeakDbtp: measurement.truePeakDbtp,
      },
    );
    const wrapper = mount(VerifyView, {
      props: {
        simple: true,
        fileName: "录音.wav",
        processResult,
        verifyReport: report,
        originalChannels: classroom,
        processedChannels: classroom,
      },
    });
    await vi.waitFor(() => expect(wrapper.find(".ab-player__play").exists()).toBe(true));
    const exportWav = () => wrapper.get(".export-panel__buttons button");
    expect(wrapper.get(".verdict").text()).toContain(t("verify.listen.harsh"));
    expect(wrapper.get(".verdict__result").text()).toContain(t("verify.overall.fail"));
    expect(wrapper.get(".review-report").attributes("open")).toBeUndefined();
    expect(wrapper.get(".ab-player__play").classes()).toContain("al-button--primary");
    expect(exportWav().attributes("disabled")).toBeUndefined();
    await wrapper.setProps({ verifyReport: { ...report, overallStatus: "pass", metrics: [] }, simple: false });
    expect(wrapper.get(".review-report").attributes("open")).toBeDefined();
    expect(exportWav().classes()).toContain("al-button--primary");
    await wrapper.setProps({ exportDisabled: true });
    expect(wrapper.get(".verdict").text()).toContain(t("ink.preview"));
    expect(exportWav().attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("展示 A/B、指标、频谱与导出", async () => {
    const wrapper = mount(VerifyView, {
      props: {
        fileName: "课堂录音.wav",
        processResult,
        verifyReport,
        originalChannels: classroom,
        processedChannels: classroom,
      },
    });
    await flushPromises();
    // 播放器与图表在首帧后挂载（拆分处理完成时的渲染任务），等一拍再断言。
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flushPromises();
    expect(wrapper.text()).toContain("处理前后对比");
    expect(wrapper.text()).toContain("等响度对齐");
    expect(wrapper.text()).toContain("指标变化");
    expect(wrapper.text()).toContain("17 段频谱对比");
    expect(wrapper.text()).toContain("下载 WAV");
    expect(wrapper.text()).toContain("下载参数 JSON");
    expect(wrapper.text()).toContain("课堂录音-audiolens.wav");
    expect(wrapper.findAll(".ab-player__track-button")).toHaveLength(2);
    expect(wrapper.find('[data-tour="ab-switch"]').exists()).toBe(true);
    const buttons = wrapper.findAll("button");
    await buttons.find((button) => button.text() === t("verify.downloadWav"))?.trigger("click");
    await buttons.find((button) => button.text() === t("verify.downloadParams"))?.trigger("click");
    await buttons.find((button) => button.text() === t("verify.rediagnose"))?.trigger("click");
    expect(wrapper.emitted("export-wav")).toHaveLength(1);
    expect(wrapper.emitted("export-params")).toHaveLength(1);
    expect(wrapper.emitted("rediagnose")).toHaveLength(1);
    expect(wrapper.findAll(".metric-table__table tbody tr")).toHaveLength(7);
    expect(wrapper.findAll(".spectrum-chart tbody tr")).toHaveLength(17);
  });

  it("处理链阶段数与返回参数动作保持", async () => {
    const wrapper = mount(VerifyView, {
      props: {
        fileName: "课堂录音.wav",
        processResult: processResultWithStages,
        verifyReport,
        originalChannels: classroom,
        processedChannels: classroom,
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="process-chain"]').text()).toContain(
      t("verify.chainStages").replace("{count}", "1"),
    );
    const back = wrapper.findAll("button").find((button) => button.text() === t("verify.backToParams"));
    await back?.trigger("click");
    expect(wrapper.emitted("back-to-params")).toHaveLength(1);
    wrapper.unmount();
  });
});

describe("WorkspaceView", () => {
  it("展示工作区入口并说明视频单独导出、批量队列仅处理音频", () => {
    const wrapper = mount(WorkspaceView);
    expect(wrapper.get('[data-testid="workspace-root"]').text()).toContain(t("workspace.title"));
    expect(wrapper.find('[data-testid="workspace-file-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workspace-directory-input"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workspace-drop"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workspace-preset"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workspace-start"]').exists()).toBe(true);
    expect(wrapper.get(".workspace-view__video").text()).toBe(
      "在文件列表点「处理视频」，调好声音后导出 MP4。批量队列只处理音频。",
    );
    wrapper.unmount();
  });
});
