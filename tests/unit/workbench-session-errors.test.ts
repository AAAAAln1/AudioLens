/**
 * 工作台会话错误路径：导入、参数、处理、导出、预设与 Agent 应用。
 */
import { computed, shallowRef } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createResultIdentity } from "../../src/app/result-identity";
import { createPipelineState } from "../../src/app/pipeline-state";
import type { UsePipelineReturn } from "../../src/app/pipeline-types";
import { useWorkbenchSession } from "../../src/app/useWorkbenchSession";
import { AudioLensError } from "../../src/core/errors";
import { createDefaultState } from "../../src/core/params/defaults";
import { measurementFixture } from "./agent/measurement-fixture";

let stub: UsePipelineReturn | null = null;

vi.mock("../../src/app/usePipeline", () => ({
  usePipeline: () => {
    if (!stub) {
      throw new Error("pipeline stub 未初始化");
    }
    return stub;
  },
}));

/** 流水线桩与可断言的 spy。 */
interface StubBundle {
  readonly pipeline: UsePipelineReturn;
  readonly spies: {
    readonly loadFile: ReturnType<typeof vi.fn>;
    readonly loadSample: ReturnType<typeof vi.fn>;
    readonly runDiagnosis: ReturnType<typeof vi.fn>;
    readonly applyParams: ReturnType<typeof vi.fn>;
    readonly updateParam: ReturnType<typeof vi.fn>;
    readonly resetParam: ReturnType<typeof vi.fn>;
    readonly setParamState: ReturnType<typeof vi.fn>;
    readonly invalidateResult: ReturnType<typeof vi.fn>;
    readonly exportWav: ReturnType<typeof vi.fn>;
    readonly exportParams: ReturnType<typeof vi.fn>;
    readonly previewWithPatch: ReturnType<typeof vi.fn>;
    readonly clearError: ReturnType<typeof vi.fn>;
    readonly cancelProcessing: ReturnType<typeof vi.fn>;
  };
}

/**
 * 构造流水线桩。
 *
 * @returns 桩与 spy
 */
function createStub(): StubBundle {
  const state = shallowRef(createPipelineState());
  const loadFile = vi.fn(async () => {
    throw new AudioLensError("DECODE_FAILED", "坏文件");
  });
  const loadSample = vi.fn(async () => {
    throw new AudioLensError("DECODE_FAILED", "坏样片");
  });
  const runDiagnosis = vi.fn(async () => {
    throw new AudioLensError("MEASURE_FAILED", "测量失败");
  });
  const applyParams = vi.fn(async () => ({ cancelled: false, result: null }));
  const updateParam = vi.fn(() => {
    throw new AudioLensError("PARAM_INVALID", "非法值");
  });
  const resetParam = vi.fn();
  const setParamState = vi.fn();
  const invalidateResult = vi.fn();
  const exportWav = vi.fn(() => {
    throw new AudioLensError("EXPORT_FAILED", "导出失败");
  });
  const exportParams = vi.fn(() => {
    throw new AudioLensError("EXPORT_FAILED", "导出参数失败");
  });
  const previewWithPatch = vi.fn(async () => ({
    samples: [new Float32Array(8)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurementFixture(),
    metricsAfter: measurementFixture(),
    warnings: [],
    deterministicFingerprint: "preview-fp",
  }));
  const clearError = vi.fn();
  const cancelProcessing = vi.fn();
  const pipeline: UsePipelineReturn = {
    identity: createResultIdentity(() => state.value),
    chain: "product",
    state,
    paramValidationMessage: computed(() => null),
    isProcessing: computed(() => false),
    loadFile,
    loadSample,
    runDiagnosis,
    translateIntent: vi.fn(async () => ({ proposal: {}, warnings: [], mode: "template" as const })),
    cancelTranslation: vi.fn(),
    applyParams,
    cancelProcessing,
    reset: vi.fn(),
    updateParam,
    resetParam,
    setParamState,
    invalidateResult,
    mergeParams: vi.fn(() => createDefaultState()),
    previewWithPatch,
    clearError,
    exportWav,
    exportParams,
    getOriginalChannels: vi.fn(() => []),
    getProcessedChannels: vi.fn(() => []),
  };
  return {
    pipeline,
    spies: {
      loadFile,
      loadSample,
      runDiagnosis,
      applyParams,
      updateParam,
      resetParam,
      setParamState,
      invalidateResult,
      exportWav,
      exportParams,
      previewWithPatch,
      clearError,
      cancelProcessing,
    },
  };
}

beforeEach(() => {
  stub = createStub().pipeline;
});

describe("工作台会话错误路径", () => {
  it("导入与重新诊断失败写入 uiError", async () => {
    const session = useWorkbenchSession();
    await session.handleFile(new File([], "a.wav"));
    expect(session.uiError.value?.code).toBe("DECODE_FAILED");
    await session.handleSample("melodic");
    expect(session.uiError.value?.message).toBe("坏样片");
    await session.rediagnose();
    expect(session.uiError.value?.code).toBe("MEASURE_FAILED");
    session.dismissError();
    expect(session.uiError.value).toBeNull();
  });

  it("参数编辑失败写入 paramEditError，非 Error 转字符串", () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    session.updateParam("eq.step", 2);
    expect(session.paramEditError.value).toBe("非法值");
    bundle.spies.updateParam.mockImplementationOnce(() => {
      throw "字符串错误";
    });
    session.updateParam("eq.step", 3);
    expect(session.paramEditError.value).toBe("字符串错误");
  });

  it("处理、导出与重置参数失败写入 uiError", async () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    bundle.spies.applyParams.mockRejectedValueOnce(new AudioLensError("PROCESS_FAILED", "处理失败"));
    await session.applyParams(false);
    expect(session.uiError.value?.code).toBe("PROCESS_FAILED");
    session.exportWav();
    expect(session.uiError.value?.code).toBe("EXPORT_FAILED");
    session.exportParams();
    expect(session.uiError.value?.message).toBe("导出参数失败");
    bundle.spies.resetParam.mockImplementationOnce(() => {
      throw new AudioLensError("PARAM_INVALID", "重置失败");
    });
    session.resetParam("eq.step");
    expect(session.uiError.value?.message).toBe("重置失败");
  });

  it("内置预设应用与强度切换失败写入 uiError", async () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    bundle.spies.applyParams.mockRejectedValueOnce(new AudioLensError("PROCESS_FAILED", "预设处理失败"));
    await session.applyBuiltInPreset("general-enhance");
    expect(session.uiError.value?.message).toBe("预设处理失败");
    expect(session.activePresetId.value).toBeNull();
    await session.applyBuiltInPreset("general-enhance");
    expect(session.activePresetId.value).toBe("general-enhance");
    bundle.spies.applyParams.mockRejectedValueOnce(new AudioLensError("PROCESS_FAILED", "强度处理失败"));
    await session.applyBuiltInPreset("podcast", "strong");
    expect(session.uiError.value?.message).toBe("强度处理失败");
    expect(session.activePresetId.value).toBe("general-enhance");
    expect(session.presetIntensity.value).toBe("standard");
  });

  it("撤销预设时恢复失败写入 uiError", async () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    await session.applyBuiltInPreset("general-enhance");
    bundle.spies.setParamState.mockImplementationOnce(() => {
      throw new AudioLensError("PARAM_INVALID", "恢复失败");
    });
    session.undoBuiltInPreset();
    expect(session.uiError.value?.message).toBe("恢复失败");
  });

  it("Agent 应用被取消时抛 PROCESS_ABORTED，指纹读取真实结果", async () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    bundle.spies.applyParams.mockResolvedValueOnce({ cancelled: true, result: null });
    await expect(session.applyAgentParams(createDefaultState())).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(session.getAgentResultFingerprint()).toBeNull();
    bundle.pipeline.state.value = {
      ...bundle.pipeline.state.value,
      processResult: {
        samples: [new Float32Array(8)],
        sampleRate: 48000,
        stages: [],
        metricsBefore: measurementFixture(),
        metricsAfter: measurementFixture(),
        warnings: [],
        deterministicFingerprint: "fp-1",
      },
    };
    expect(session.getAgentResultFingerprint()).toBe("fp-1");
  });

  it("displayError 优先流水线错误，清除后回落到 uiError", () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    session.handleDropError({ code: "UI", message: "界面错误" });
    expect(session.displayError.value?.code).toBe("UI");
    bundle.pipeline.state.value = {
      ...bundle.pipeline.state.value,
      error: { code: "PIPE", message: "流水线错误" },
    };
    expect(session.displayError.value?.code).toBe("PIPE");
    bundle.pipeline.state.value = { ...bundle.pipeline.state.value, error: null };
    expect(session.displayError.value?.code).toBe("UI");
  });

  it("预览补丁与选区透传", async () => {
    const bundle = createStub();
    stub = bundle.pipeline;
    const session = useWorkbenchSession();
    const preview = await session.previewAgentPatch({ "eq.step": 0.9 });
    expect(preview.before.lufs).toBeDefined();
    expect(bundle.spies.previewWithPatch).toHaveBeenCalledWith({ "eq.step": 0.9 });
    session.updateSelection(10, 20);
    expect(session.selection.value).toEqual({ startSample: 10, endSample: 20 });
    session.cancelProcessing();
    expect(bundle.spies.cancelProcessing).toHaveBeenCalled();
  });
});
