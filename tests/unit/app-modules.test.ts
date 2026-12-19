// @vitest-environment jsdom
/**
 * 应用层基础模块：下载、错误收敛、快捷键、Preset 动作、布局与意图翻译。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AudioLensError } from "../../src/core/errors";
import { diagnose } from "../../src/core/diagnose/index";
import { createPipelineState } from "../../src/app/pipeline-state";
import { createIntentTranslator } from "../../src/app/pipeline-translate";
import { triggerDownload } from "../../src/app/download";
import { toUiError } from "../../src/app/ui-error";
import { SHORTCUT_ROWS, createShortcutHandler, type ShortcutActions } from "../../src/app/useAppShortcuts";
import { usePresetActions } from "../../src/app/usePresetActions";
import { useWorkbenchLayout } from "../../src/app/useWorkbenchLayout";
import { LAYOUT_LIMITS } from "../../src/app/layout";
import type { UsePresetReturn } from "../../src/app/usePreset";
import type { IntentTranslation } from "../../src/app/pipeline-types";
import { measurementFixture } from "./agent/measurement-fixture";

/**
 * 构造键盘事件。
 *
 * @param init 初始化
 * @param target 事件目标
 * @returns 事件
 */
function keyEvent(init: KeyboardEventInit, target?: HTMLElement): KeyboardEvent {
  const event = new KeyboardEvent("keydown", init);
  if (target) {
    Object.defineProperty(event, "target", { value: target });
  }
  return event;
}

/**
 * 构造快捷键动作桩。
 *
 * @returns 动作
 */
function shortcutActions(): ShortcutActions {
  return {
    undo: vi.fn(),
    redo: vi.fn(),
    openImport: vi.fn(),
    apply: vi.fn(),
    exportWav: vi.fn(),
    cancelProcessing: vi.fn(),
    closeLayer: vi.fn(() => false),
    toggleShortcuts: vi.fn(),
    isParameterView: vi.fn(() => true),
    hasResult: vi.fn(() => true),
    reportMissingResult: vi.fn(),
    isProcessing: vi.fn(() => false),
  };
}

describe("triggerDownload", () => {
  it("创建 Blob URL、点击并回收", () => {
    const url = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
    const previousCreate = url.createObjectURL;
    const previousRevoke = url.revokeObjectURL;
    const create = vi.fn(() => "blob:mock");
    const revoke = vi.fn();
    url.createObjectURL = create;
    url.revokeObjectURL = revoke;
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    triggerDownload(new Blob(["data"]), "a.wav");
    expect(create).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:mock");
    click.mockRestore();
    url.createObjectURL = previousCreate;
    url.revokeObjectURL = previousRevoke;
  });

  it("环境不支持时抛错", () => {
    const url = URL as unknown as { createObjectURL?: unknown };
    const previous = url.createObjectURL;
    url.createObjectURL = undefined;
    expect(() => triggerDownload(new Blob(["x"]), "a.wav")).toThrow("当前环境不支持文件下载");
    url.createObjectURL = previous;
  });

  it("本机便携版走 result 落盘接口且不触发浏览器下载", async () => {
    const meta = document.createElement("meta");
    meta.name = "audiolens-local-export";
    meta.content = "1";
    document.head.appendChild(meta);
    const fetchMock = vi.fn(async () => ({ ok: true }) as Response);
    vi.stubGlobal("fetch", fetchMock);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    try {
      triggerDownload(new Blob(["data"]), "a.wav");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/local/export?name=${encodeURIComponent("a.wav")}`,
        expect.objectContaining({ method: "POST" }),
      );
      expect(click).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      meta.remove();
      vi.unstubAllGlobals();
    }
  });

  it("本机落盘失败时回退到浏览器下载", async () => {
    const meta = document.createElement("meta");
    meta.name = "audiolens-local-export";
    meta.content = "1";
    document.head.appendChild(meta);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const url = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
    const previousCreate = url.createObjectURL;
    const previousRevoke = url.revokeObjectURL;
    url.createObjectURL = vi.fn(() => "blob:fallback");
    url.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    try {
      triggerDownload(new Blob(["data"]), "b.wav");
      await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect(url.revokeObjectURL).toHaveBeenCalledWith("blob:fallback");
    } finally {
      click.mockRestore();
      meta.remove();
      vi.unstubAllGlobals();
      url.createObjectURL = previousCreate;
      url.revokeObjectURL = previousRevoke;
    }
  });
});

describe("toUiError", () => {
  it("保留 AudioLensError 错误码，其余归为 UNKNOWN", () => {
    expect(toUiError(new AudioLensError("PARAM_INVALID", "坏参数"))).toEqual({
      code: "PARAM_INVALID",
      message: "坏参数",
    });
    expect(toUiError(new Error("boom"))).toEqual({ code: "UNKNOWN", message: "boom" });
    expect(toUiError("text")).toEqual({ code: "UNKNOWN", message: "text" });
  });
});

describe("createShortcutHandler", () => {
  it("输入框聚焦时不抢占撤销快捷键", () => {
    const actions = shortcutActions();
    const handler = createShortcutHandler(actions);
    const input = document.createElement("input");
    const event = keyEvent({ key: "z", ctrlKey: true }, input);
    const prevent = vi.spyOn(event, "preventDefault");
    handler(event);
    expect(actions.undo).not.toHaveBeenCalled();
    expect(prevent).not.toHaveBeenCalled();
  });

  it("撤销、重做、导入、处理、导出与帮助", () => {
    const actions = shortcutActions();
    const handler = createShortcutHandler(actions);
    handler(keyEvent({ key: "z", ctrlKey: true }));
    expect(actions.undo).toHaveBeenCalledTimes(1);
    handler(keyEvent({ key: "Z", ctrlKey: true, shiftKey: true }));
    expect(actions.redo).toHaveBeenCalledTimes(1);
    handler(keyEvent({ key: "o", metaKey: true }));
    expect(actions.openImport).toHaveBeenCalledTimes(1);
    handler(keyEvent({ key: "Enter", ctrlKey: true }));
    expect(actions.apply).toHaveBeenCalledTimes(1);
    handler(keyEvent({ key: "e", ctrlKey: true }));
    expect(actions.exportWav).toHaveBeenCalledTimes(1);
    handler(keyEvent({ key: "?" }));
    expect(actions.toggleShortcuts).toHaveBeenCalledTimes(1);
  });

  it("无结果时导出给出提示，非参数页不处理", () => {
    const actions = shortcutActions();
    actions.hasResult = vi.fn(() => false);
    actions.isParameterView = vi.fn(() => false);
    const handler = createShortcutHandler(actions);
    handler(keyEvent({ key: "e", ctrlKey: true }));
    expect(actions.reportMissingResult).toHaveBeenCalledTimes(1);
    handler(keyEvent({ key: "Enter", ctrlKey: true }));
    expect(actions.apply).not.toHaveBeenCalled();
    handler(keyEvent({ key: "x" }));
    expect(actions.undo).not.toHaveBeenCalled();
  });

  it("Escape 优先关闭弹层，其次取消处理", () => {
    const actions = shortcutActions();
    actions.closeLayer = vi.fn(() => true);
    const handler = createShortcutHandler(actions);
    handler(keyEvent({ key: "Escape" }));
    expect(actions.cancelProcessing).not.toHaveBeenCalled();
    actions.closeLayer = vi.fn(() => false);
    actions.isProcessing = vi.fn(() => true);
    handler(keyEvent({ key: "Escape" }));
    expect(actions.cancelProcessing).toHaveBeenCalledTimes(1);
    expect(SHORTCUT_ROWS.length).toBeGreaterThanOrEqual(10);
  });
});

describe("usePresetActions", () => {
  /**
   * 构造 Preset 管理器桩。
   *
   * @returns 管理器
   */
  function fakePreset(): UsePresetReturn {
    return {
      save: vi.fn(),
      list: vi.fn(() => [{ name: "我的预设", note: "", createdBy: "user" }]),
      load: vi.fn(),
      remove: vi.fn(),
      exportCurrent: vi.fn(),
      importFile: vi.fn(async () => undefined),
    };
  }

  it("成功路径刷新列表并清理错误", async () => {
    const preset = fakePreset();
    const reportError = vi.fn();
    const recordHistory = vi.fn();
    const clearError = vi.fn();
    const confirmOverwrite = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const actions = usePresetActions({ preset, reportError, recordHistory, clearError, confirmOverwrite });
    actions.refreshPresets();
    expect(actions.presets.value).toHaveLength(1);
    await actions.savePreset("我的预设", "");
    expect(preset.save).not.toHaveBeenCalled();
    await actions.savePreset("我的预设", "");
    expect(confirmOverwrite).toHaveBeenCalledTimes(2);
    actions.exportPreset("我的预设", "");
    actions.loadPreset("我的预设");
    actions.removePreset("我的预设");
    await actions.importPreset(new File(["{}"], "p.json"));
    expect(preset.save).toHaveBeenCalledTimes(1);
    expect(preset.exportCurrent).toHaveBeenCalledTimes(1);
    expect(recordHistory).toHaveBeenCalledWith("我的预设");
    expect(preset.remove).toHaveBeenCalledTimes(1);
    expect(preset.importFile).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("失败路径上报错误且不清理错误", () => {
    const preset = fakePreset();
    preset.save = vi.fn(() => {
      throw new AudioLensError("PRESET_INVALID", "名称非法");
    });
    const reportError = vi.fn();
    const clearError = vi.fn();
    const actions = usePresetActions({ preset, reportError, recordHistory: vi.fn(), clearError });
    actions.savePreset("", "");
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(clearError).not.toHaveBeenCalled();
  });
});

describe("useWorkbenchLayout", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("宽度与高度受上下限约束，折叠与恢复默认", () => {
    const api = useWorkbenchLayout();
    api.setLeftWidth(9999);
    expect(api.layout.value.leftWidth).toBe(LAYOUT_LIMITS.left.max);
    api.setRightWidth(1);
    expect(api.layout.value.rightWidth).toBe(LAYOUT_LIMITS.right.min);
    api.setPlayerHeight(1);
    expect(api.layout.value.playerHeight).toBe(LAYOUT_LIMITS.player.min);
    api.setDisplayHeight(9999);
    expect(api.layout.value.displayHeight).toBe(LAYOUT_LIMITS.display.max);
    api.setAgentInputHeight(9999);
    expect(api.layout.value.agentInputHeight).toBe(LAYOUT_LIMITS.agentInput.max);
    api.collapseLeft();
    expect(api.layout.value.leftCollapsed).toBe(true);
    api.expandLeft();
    expect(api.layout.value.leftCollapsed).toBe(false);
    api.collapseRight();
    expect(api.layout.value.rightCollapsed).toBe(true);
    api.expandRight();
    expect(api.layout.value.rightCollapsed).toBe(false);
    api.resetLeftWidth();
    expect(api.layout.value.leftWidth).toBe(LAYOUT_LIMITS.left.default);
    api.resetRightWidth();
    expect(api.layout.value.rightWidth).toBe(LAYOUT_LIMITS.right.default);
    api.restoreLayout();
    expect(api.layout.value.playerHeight).toBe(LAYOUT_LIMITS.player.default);
    expect(api.layout.value.displayHeight).toBe(LAYOUT_LIMITS.display.default);
    expect(localStorage.getItem("audiolens.layout.v1")).not.toBeNull();
  });

  it("视口宽度决定三栏或堆叠，并响应 resize", () => {
    const api = useWorkbenchLayout();
    api.viewportWidth.value = 800;
    expect(api.resolved.value.wide).toBe(false);
    api.viewportWidth.value = 1280;
    expect(api.resolved.value.wide).toBe(true);
    const spy = vi.spyOn(window, "innerWidth", "get").mockReturnValue(1024);
    api.onResize();
    expect(api.viewportWidth.value).toBe(1024);
    spy.mockRestore();
  });
});

describe("createIntentTranslator", () => {
  /**
   * 构造 ready 状态。
   *
   * @returns 状态
   */
  function readyState() {
    const measurement = measurementFixture();
    return {
      ...createPipelineState(),
      stage: "ready" as const,
      measurement,
      diagnosis: diagnose(measurement),
    };
  }

  it("阶段或诊断不满足时抛类型化错误", async () => {
    const setParams = vi.fn();
    const idle = createIntentTranslator({
      translate: vi.fn(),
      chain: "product",
      getState: () => createPipelineState(),
      setParams,
    });
    await expect(idle.translate("更响")).rejects.toMatchObject({ code: "PIPELINE_INVALID_TRANSITION" });
    const missing = createIntentTranslator({
      translate: vi.fn(),
      chain: "product",
      getState: () => ({ ...createPipelineState(), stage: "ready" as const }),
      setParams,
    });
    await expect(missing.translate("更响")).rejects.toMatchObject({ code: "PARAM_MISSING" });
    expect(setParams).not.toHaveBeenCalled();
  });

  it("空文本恢复默认参数", async () => {
    const setParams = vi.fn();
    const translator = createIntentTranslator({
      translate: vi.fn(),
      chain: "product",
      getState: readyState,
      setParams,
    });
    const result = await translator.translate("   ");
    expect(result).toEqual({ proposal: {}, warnings: [], mode: "template" });
    expect(setParams).toHaveBeenCalledTimes(1);
  });

  it("成功提案按处理链过滤并以 model 来源写入", async () => {
    const setParams = vi.fn();
    const translate = vi.fn(
      async (): Promise<IntentTranslation> => ({
        proposal: {
          "loudness.targetLufs": { value: -14, reason: "更响" },
          "filter.monoBelowEnabled": { value: true, reason: null },
        },
        warnings: [],
        mode: "llm",
      }),
    );
    const translator = createIntentTranslator({ translate, chain: "product", getState: readyState, setParams });
    const result = await translator.translate("更响");
    expect(result.mode).toBe("llm");
    const written = setParams.mock.calls[0]?.[0] as Record<string, { value: unknown; source: string }>;
    expect(written["loudness.targetLufs"]?.value).toBe(-14);
    expect(written["loudness.targetLufs"]?.source).toBe("model");
    expect(written["filter.monoBelowEnabled"]?.value).toBe(true);
  });

  it("修订变化时拒收迟到提案，不覆盖新的手调", async () => {
    let revision = 1;
    const setParams = vi.fn();
    const translator = createIntentTranslator({
      translate: async () => ({ proposal: {}, warnings: [], mode: "template" }),
      chain: "product",
      getRevision: () => String(revision),
      getState: readyState,
      setParams,
    });
    const task = translator.translate("更响");
    revision++;
    expect((await task).warnings).toContain("LLM_ABORTED");
    expect(setParams).not.toHaveBeenCalled();
  });

  it("非法交叉约束抛 PARAM_INVALID", async () => {
    const translator = createIntentTranslator({
      translate: vi.fn(
        async (): Promise<IntentTranslation> => ({
          proposal: {
            "dynamics.crossoverHz": {
              value: [2000, 200, 8000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
              reason: null,
            },
          },
          warnings: [],
          mode: "llm",
        }),
      ),
      chain: "product",
      getState: readyState,
      setParams: vi.fn(),
    });
    await expect(translator.translate("更响")).rejects.toMatchObject({ code: "PARAM_INVALID" });
  });

  it("取消进行中的翻译返回 LLM_ABORTED 警告", async () => {
    const translator = createIntentTranslator({
      translate: (_request, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new AudioLensError("LLM_ABORTED", "已取消"));
          });
        }),
      chain: "product",
      getState: readyState,
      setParams: vi.fn(),
    });
    const pending = translator.translate("更响");
    translator.cancel();
    await expect(pending).resolves.toMatchObject({ warnings: ["LLM_ABORTED"], mode: "template" });
  });
});
