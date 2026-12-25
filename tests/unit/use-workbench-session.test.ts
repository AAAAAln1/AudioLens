// @vitest-environment jsdom
import "./mock-sample-extraction";
/**
 * 工作台会话用例：样片导入、参数编辑、处理、Agent 宿主适配、预设与导出错误收敛。
 */
import fs from "node:fs";
import path from "node:path";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkbenchSession } from "../../src/app/useWorkbenchSession";

beforeEach(() => {
  // 预制样片来自静态资源；用 1 秒夹具 WAV 字节替代，避免真实网络与长音频开销。
  const wav = fs.readFileSync(path.resolve("tests/fixtures/input/voice.wav"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([wav]) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useWorkbenchSession", () => {
  it("样片→参数→处理→Agent 适配→导出错误→重置", async () => {
    const session = useWorkbenchSession();
    await session.handleSample("melodic");
    await nextTick();
    expect(session.state.value.stage).toBe("ready");
    expect(session.view.value).toBe("diagnosis");
    expect(session.originalChannels.value.length).toBeGreaterThan(0);

    session.updateParam("loudness.targetLufs", -15);
    expect(session.state.value.params["loudness.targetLufs"]?.value).toBe(-15);
    expect(session.paramHistory.canUndo.value).toBe(true);
    session.paramHistory.undo();
    expect(session.state.value.params["loudness.targetLufs"]?.value).toBe(-16);

    const result = await session.applyAgentParams(session.state.value.params);
    await nextTick();
    expect(result.samples.length).toBeGreaterThan(0);
    expect(session.state.value.stage).toBe("done");
    expect(session.view.value).toBe("verify");
    expect(session.getAgentResultFingerprint()).not.toBeNull();

    const preview = await session.previewAgentPatch({ "loudness.targetLufs": -15 });
    expect(Number.isFinite(preview.after.lufs)).toBe(true);

    session.restoreAgentParams(session.state.value.params);
    expect(session.state.value.processResult).toBeNull();
    expect(session.state.value.resultStale).toBe(true);

    session.exportWav();
    expect(session.uiError.value?.code).toBe("EXPORT_FAILED");
    session.dismissError();
    expect(session.uiError.value).toBeNull();

    session.resetSession();
    expect(session.state.value.stage).toBe("idle");
    expect(session.view.value).toBe("import");
  }, 60000);

  it("内置预设应用、强度切换与撤销", async () => {
    const session = useWorkbenchSession();
    await session.handleSample("melodic");
    await nextTick();
    await session.applyBuiltInPreset("general-enhance");
    await nextTick();
    expect(session.view.value).toBe("verify");
    expect(session.activePresetId.value).toBe("general-enhance");
    expect(session.state.value.processResult).not.toBeNull();
    expect(session.presetResult.value).toContain("通用音质增强");
    await session.applyBuiltInPreset("general-enhance", "light");
    expect(session.presetIntensity.value).toBe("light");
    session.undoBuiltInPreset();
    expect(session.activePresetId.value).toBeNull();
    expect(session.state.value.resultStale).toBe(true);
  }, 120000);

  it("Preset 保存、加载、导出与删除", async () => {
    localStorage.clear();
    const session = useWorkbenchSession();
    await session.handleSample("melodic");
    await nextTick();
    session.savePreset("会话预设", "测试");
    expect(session.presets.value.some((preset) => preset.name === "会话预设")).toBe(true);
    session.updateParam("loudness.targetLufs", -15);
    session.loadPreset("会话预设");
    expect(session.state.value.params["loudness.targetLufs"]?.value).toBe(-16);
    session.removePreset("会话预设");
    expect(session.presets.value.some((preset) => preset.name === "会话预设")).toBe(false);
    localStorage.clear();
  }, 60000);

  it("工作区加载视频样片进入诊断，普通音频仍停留在工作区", async () => {
    const session = useWorkbenchSession();
    session.view.value = "workspace";
    await session.handleSample("melodic");
    await nextTick();
    expect(session.view.value).toBe("diagnosis");
    session.resetSession();
    await nextTick();
    session.view.value = "workspace";
    const wav = fs.readFileSync(path.resolve("tests/fixtures/input/voice.wav"));
    await session.handleFile(new File([wav], "voice.wav", { type: "audio/wav" }));
    await nextTick();
    expect(session.view.value).toBe("workspace");
    session.view.value = "diagnosis";
    session.resetSession();
    await nextTick();
    expect(session.view.value).toBe("import");
  }, 60000);
});
