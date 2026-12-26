// @vitest-environment jsdom
import "../mock-sample-extraction";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioLensError } from "../../../src/core/errors";
import { measure } from "../../../src/core/measure/index";
import { createDefaultState } from "../../../src/core/params/defaults";
import { setValue } from "../../../src/core/params/store";
import { toPreset, serializePreset } from "../../../src/core/params/preset";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import { usePreset } from "../../../src/app/usePreset";
import { sanitizeBaseName } from "../../../src/core/export/filename";
import { usePipeline } from "../../../src/app/usePipeline";
import { AGENT_CONFIG } from "../../../src/app/agent-config";
import type { MeasureFn, ProcessFn } from "../../../src/app/audio-jobs";
import { canTransition, createPipelineState, transition } from "../../../src/app/pipeline-state";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * 用夹具 WAV 字节替换样片静态资源。
 *
 * @param name 夹具名
 */
function stubFixtureFetch(name: string): void {
  const wav = fs.readFileSync(path.resolve(`tests/fixtures/input/${name}.wav`));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([wav]) })),
  );
}

/**
 * 生成 8192 采样的双声道正弦。
 *
 * @returns 声道
 */
function tone(): Float32Array[] {
  const channel = new Float32Array(8192);
  for (let index = 0; index < channel.length; index += 1) {
    channel[index] = 0.2 * Math.sin((2 * Math.PI * 440 * index) / 48000);
  }
  return [channel, channel.slice()];
}

const measureFn: MeasureFn = async (samples, sampleRate) => measure(samples, sampleRate);

/**
 * 读取 Blob 文本（jsdom 的 Blob 无 text 方法）。
 *
 * @param blob Blob
 * @returns 文本
 */
function readBlob(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

const processFn: ProcessFn = async (samples, sampleRate, _params, options) => {
  options?.onProgress?.({ stageName: "参数校验", completedStages: 1, totalStages: 13 });
  const output = samples.map((channel) => channel.slice());
  const result: ProcessResult = {
    samples: output,
    sampleRate,
    stages: [],
    metricsBefore: measure(samples, sampleRate),
    metricsAfter: measure(output, sampleRate),
    warnings: [],
    deterministicFingerprint: "0123456789abcdef",
  };
  return result;
};

describe("pipeline-state", () => {
  it("允许计划内的状态转移并记录 from/to/reason", () => {
    let state = createPipelineState();
    expect(state.stage).toBe("idle");
    state = transition(state, "decoding", "导入");
    state = transition(state, "measuring", "测量");
    state = transition(state, "diagnosing", "诊断");
    state = transition(state, "ready", "完成");
    state = transition(state, "processing", "处理");
    state = transition(state, "verifying", "验证");
    state = transition(state, "done", "完成");
    state = transition(state, "idle", "重置");
    expect(state.transitions).toHaveLength(8);
    expect(state.transitions[0]).toEqual({ from: "idle", to: "decoding", reason: "导入" });
    expect(canTransition("idle", "decoding")).toBe(true);
    expect(canTransition("verifying", "done")).toBe(true);
  });

  it("非法转移抛出类型化错误", () => {
    const state = createPipelineState();
    expect(() => transition(state, "done", "跳跃")).toThrowError(AudioLensError);
    try {
      transition(state, "done", "跳跃");
    } catch (error) {
      expect(error).toBeInstanceOf(AudioLensError);
      expect((error as AudioLensError).code).toBe("PIPELINE_INVALID_TRANSITION");
    }
  });

  it("任意状态可进入 error 并从 error 回到 idle", () => {
    let state = createPipelineState();
    state = transition(state, "decoding", "导入");
    state = transition(state, "error", "失败");
    state = transition(state, "idle", "重试");
    expect(state.stage).toBe("idle");
  });
});

describe("usePipeline", () => {
  it("loadFile 完成解码、测量与诊断", async () => {
    const pipeline = usePipeline({
      decodeFile: async () => ({ sampleRate: 48000, channels: 2, samplesPerChannel: 8192, samples: tone() }),
      measure: measureFn,
      process: processFn,
    });
    const file = new File(["x"], "测试.wav", { type: "audio/wav" });
    await pipeline.loadFile(file);
    expect(pipeline.state.value.stage).toBe("ready");
    expect(pipeline.state.value.fileName).toBe("测试.wav");
    expect(pipeline.state.value.audioInfo).toMatchObject({
      sampleRate: 48000,
      channels: 2,
      samplesPerChannel: 8192,
      mode: "memory",
      longAudio: false,
    });
    expect(pipeline.state.value.audioInfo?.capacityLabel).toContain("整段驻留");
    expect(pipeline.state.value.measurement?.lufs).toBeTypeOf("number");
    expect(pipeline.state.value.diagnosis?.schemaVersion).toBe(1);
    expect(pipeline.paramValidationMessage.value).toBeNull();
    expect(pipeline.state.value.transitions.map((item) => item.to)).toEqual([
      "decoding",
      "measuring",
      "diagnosing",
      "ready",
    ]);
  });

  it("loadSample 从静态资源加载样片并触发诊断", async () => {
    const wav = fs.readFileSync(path.resolve("tests/fixtures/input/interview.wav"));
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([wav]) }));
    vi.stubGlobal("fetch", fetchMock);
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await pipeline.loadSample("melodic");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("samples/melodic-dubstep.mp4");
    expect(pipeline.state.value.stage).toBe("ready");
    expect(pipeline.state.value.fileName).toBe("Melodic Dubstep.mp4");
    expect(pipeline.state.value.audioInfo?.channels).toBe(2);
    const codes = pipeline.state.value.diagnosis?.findings.map((finding) => finding.code) ?? [];
    expect(codes).toContain("TONE_HARSH");
    expect(codes).toContain("ARTIFACT_CLIPPING");
    await pipeline.reset();
    expect(pipeline.state.value.stage).toBe("idle");
  });

  it("loadSample 资源样片请求失败时进入错误阶段", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, blob: async () => new Blob([]) })),
    );
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await expect(pipeline.loadSample("melodic")).rejects.toThrow(AudioLensError);
    expect(pipeline.state.value.stage).toBe("error");
  });

  it("同一管线每次翻译都读取最新模型、推理强度和开关", async () => {
    stubFixtureFetch("classroom");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await pipeline.loadSample("melodic");
    const original = { ...AGENT_CONFIG };
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => new Response(null, { status: 400 }));
    vi.stubGlobal("fetch", send);
    try {
      Object.assign(AGENT_CONFIG, { enabled: true, endpoint: "/api/agent" });
      for (const [index, effort] of ["off", "low", "high", "max", undefined].entries()) {
        const model = `custom:11111111-2222-4333-8444-55555555555${index}`;
        Object.assign(AGENT_CONFIG, { model, reasoningEffort: effort });
        send.mockClear();
        await pipeline.translateIntent("让声音更响一点");
        expect(send).toHaveBeenCalledTimes(1);
        const [url, init] = send.mock.calls[0]!;
        expect(url).toBe("/api/agent");
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({ model, messages: expect.any(Array) });
        if (effort === undefined) expect(body).not.toHaveProperty("reasoningEffort");
        else expect(body.reasoningEffort).toBe(effort);
      }
      Object.assign(AGENT_CONFIG, { enabled: false });
      send.mockClear();
      expect((await pipeline.translateIntent("让声音更响一点")).mode).toBe("template");
      expect(send).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(AGENT_CONFIG, "reasoningEffort");
      Object.assign(AGENT_CONFIG, original);
    }
  });

  it("translateIntent 写入模板推导参数与理由", async () => {
    stubFixtureFetch("classroom");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await pipeline.loadSample("melodic");
    pipeline.updateParam("eq.iterations", 3);
    const prior = pipeline.state.value.params["eq.iterations"];
    const result = await pipeline.translateIntent("让声音更响一点");
    if (!("eq.iterations" in result.proposal)) expect(pipeline.state.value.params["eq.iterations"]).toEqual(prior);
    expect(result.mode).toBe("template");
    expect(Object.keys(result.proposal).length).toBeGreaterThan(0);
    const params = pipeline.state.value.params;
    const derivedKeys = Object.entries(params)
      .filter(([, entry]) => entry.source === "derived")
      .map(([key]) => key);
    expect(derivedKeys.length).toBeGreaterThan(0);
    for (const key of derivedKeys) {
      expect(params[key]?.reason).toBeTruthy();
    }
    for (const entry of Object.values(params)) {
      expect(entry.source === "derived" || entry.source === "default").toBe(true);
    }
    const unrecognized = await pipeline.translateIntent("随便说点什么");
    expect(unrecognized.mode).toBe("template");
    const reset = await pipeline.translateIntent("");
    expect(reset.proposal).toEqual({});
    expect(pipeline.state.value.params["loudness.targetLufs"]?.source).toBe("default");
  });

  it("applyParams 支持直接传入参数，并可从 done 再次处理", async () => {
    stubFixtureFetch("classroom");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await pipeline.loadSample("melodic");
    const next = setValue(createDefaultState(), "loudness.targetLufs", -15, "user", "测试");
    const first = await pipeline.applyParams({ params: next });
    expect(first.result).not.toBeNull();
    expect(pipeline.state.value.params["loudness.targetLufs"]?.value).toBe(-15);
    expect(pipeline.state.value.stage).toBe("done");
    const second = await pipeline.applyParams({ params: next });
    expect(second.cancelled).toBe(false);
    expect(second.result?.samples.length).toBe(2);
    const invalid: ParamState = {
      ...next,
      "loudness.targetLufs": { value: 999, source: "user", reason: "非法" },
    };
    await expect(pipeline.applyParams({ params: invalid })).rejects.toMatchObject({ code: "PARAM_INVALID" });
  });

  it("applyParams 生成验证报告并可导出", async () => {
    stubFixtureFetch("classroom");
    const downloads: { blob: Blob; fileName: string }[] = [];
    const exporting = usePipeline({
      measure: measureFn,
      process: processFn,
      download: (blob, fileName) => downloads.push({ blob, fileName }),
    });
    await exporting.loadSample("melodic");
    const result = await exporting.applyParams();
    expect(result.cancelled).toBe(false);
    expect(exporting.state.value.stage).toBe("done");
    expect(exporting.state.value.processResult?.samples).toHaveLength(2);
    expect(exporting.state.value.verifyReport?.metrics).toHaveLength(7);
    expect(exporting.state.value.transitions.map((item) => item.to)).toContain("processing");
    exporting.exportWav();
    exporting.exportParams();
    expect(downloads[0]?.fileName).toBe("Melodic Dubstep-audiolens.wav");
    expect(downloads[0]?.blob.type).toBe("audio/wav");
    expect(downloads[1]?.fileName).toBe("Melodic Dubstep-params.json");
    const text = await readBlob(downloads[1]?.blob ?? new Blob([]));
    const parsed = JSON.parse(text) as { schemaVersion?: number; params?: Record<string, unknown> };
    expect(parsed.schemaVersion).toBe(1);
    expect(Object.keys(parsed.params ?? {}).length).toBeGreaterThan(60);
  });

  it("previewWithPatch 与 mergeParams 不写入全局状态", async () => {
    stubFixtureFetch("classroom");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await pipeline.loadSample("melodic");
    pipeline.updateParam("dynamics.maxBoostDb", 5);
    const paramsBefore = pipeline.state.value.params;
    const preview = await pipeline.previewWithPatch({ "loudness.targetLufs": -14 });
    expect(preview.metricsAfter.lufs).toBeTypeOf("number");
    expect(pipeline.state.value.params).toBe(paramsBefore);
    expect(pipeline.state.value.params["loudness.targetLufs"]?.value).toBe(-16);
    expect(pipeline.state.value.params["dynamics.maxBoostDb"]?.value).toBe(5);
    expect(pipeline.state.value.processResult).toBeNull();
    const merged = pipeline.mergeParams({ "loudness.targetLufs": -14 });
    expect(merged["loudness.targetLufs"]?.value).toBe(-14);
    expect(merged["dynamics.maxBoostDb"]?.value).toBe(5);
    expect(() => pipeline.mergeParams({ "peak.limiterMarginDb": 0 })).toThrowError(AudioLensError);
  });

  it("cancelProcessing 中止并返回 ready", async () => {
    let signalSeen: AbortSignal | null = null;
    const hanging: ProcessFn = (samples, sampleRate, _params, options) =>
      new Promise<ProcessResult>((_resolve, reject) => {
        signalSeen = options?.signal ?? null;
        options?.signal?.addEventListener("abort", () => {
          reject(new AudioLensError("PROCESS_ABORTED", "处理已中止"));
        });
      });
    stubFixtureFetch("voice");
    const pipeline = usePipeline({ measure: measureFn, process: hanging });
    await pipeline.loadSample("melodic");
    const pending = pipeline.applyParams();
    expect(pipeline.state.value.stage).toBe("processing");
    pipeline.cancelProcessing();
    expect(pipeline.state.value.stage).toBe("ready");
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(signalSeen).not.toBeNull();
    expect((signalSeen as AbortSignal | null)?.aborted).toBe(true);
  });

  it("重新诊断与重置", async () => {
    stubFixtureFetch("voice");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await pipeline.loadSample("melodic");
    await pipeline.applyParams();
    expect(pipeline.state.value.stage).toBe("done");
    await pipeline.runDiagnosis();
    expect(pipeline.state.value.stage).toBe("ready");
    expect(pipeline.state.value.processResult).toBeNull();
    pipeline.reset();
    expect(pipeline.state.value.fileName).toBeNull();
    expect(pipeline.state.value.params).toEqual(createDefaultState());
  });

  it("参数更新、恢复与整体替换", () => {
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    pipeline.updateParam("loudness.targetLufs", -14);
    expect(pipeline.state.value.params["loudness.targetLufs"]?.source).toBe("user");
    expect(() => pipeline.updateParam("loudness.targetLufs", 0)).toThrowError(AudioLensError);
    pipeline.resetParam("loudness.targetLufs");
    expect(pipeline.state.value.params["loudness.targetLufs"]?.value).toBe(-16);
    const next: ParamState = { ...createDefaultState(), "eq.iterations": { value: 3, source: "user", reason: null } };
    pipeline.setParamState(next);
    expect(pipeline.state.value.params["eq.iterations"]?.value).toBe(3);
    expect(() => pipeline.setParamState({})).toThrowError(AudioLensError);
  });

  it("文件错误进入 error 并可清除", async () => {
    stubFixtureFetch("classroom");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await expect(pipeline.loadFile(new File(["x"], "bad.ogg"))).rejects.toMatchObject({ code: "UNSUPPORTED_FORMAT" });
    expect(pipeline.state.value.stage).toBe("error");
    expect(pipeline.state.value.error?.code).toBe("UNSUPPORTED_FORMAT");
    pipeline.clearError();
    expect(pipeline.state.value.error).toBeNull();
    await expect(pipeline.loadSample("melodic")).resolves.toBeUndefined();
    expect(pipeline.state.value.stage).toBe("ready");
  });

  it("解码失败进入 error；容量不足由解码器抛出", async () => {
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    const big = new File(["x"], "big.wav", { type: "audio/wav" });
    Object.defineProperty(big, "size", { value: 300 * 1024 * 1024 });
    await expect(pipeline.loadFile(big)).rejects.toMatchObject({ code: "DECODE_FAILED" });
    expect(pipeline.state.value.stage).toBe("error");
    const overflowing = usePipeline({
      decodeFile: async () => {
        throw new AudioLensError("FILE_TOO_LARGE", "设备内存不足且流式不可用：时长 1:00:00");
      },
      measure: measureFn,
      process: processFn,
    });
    await expect(overflowing.loadFile(new File(["x"], "huge.wav"))).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    const failing = usePipeline({
      decodeFile: async () => {
        throw new AudioLensError("DECODE_FAILED", "无法解码");
      },
      measure: measureFn,
      process: processFn,
    });
    await expect(failing.loadFile(new File(["x"], "a.wav"))).rejects.toMatchObject({ code: "DECODE_FAILED" });
    expect(failing.state.value.error?.message).toBe("无法解码");
  });

  it("applyParams 在非法参数或错误阶段拒绝", async () => {
    stubFixtureFetch("voice");
    const pipeline = usePipeline({ measure: measureFn, process: processFn });
    await expect(pipeline.applyParams()).rejects.toMatchObject({ code: "PIPELINE_INVALID_TRANSITION" });
    await pipeline.loadSample("melodic");
    pipeline.cancelProcessing();
    expect(pipeline.state.value.stage).toBe("ready");
  });

  it("sanitizeBaseName 清洗文件名", () => {
    expect(sanitizeBaseName("a/b\\c:d*e?.wav")).toBe("abcde");
    expect(sanitizeBaseName("  ...  ")).toBe("audio");
    expect(sanitizeBaseName("")).toBe("audio");
    expect(sanitizeBaseName(`${"长".repeat(200)}.wav`).length).toBe(120);
  });
});

describe("usePreset", () => {
  class MemoryStorage {
    map = new Map<string, string>();

    getItem(key: string): string | null {
      return this.map.get(key) ?? null;
    }

    setItem(key: string, value: string): void {
      this.map.set(key, value);
    }
  }

  it("保存、列表、加载与删除", () => {
    const storage = new MemoryStorage();
    let state = createDefaultState();
    const preset = usePreset({
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getFileName: () => "课堂录音.wav",
      storage,
    });
    preset.save("我的预设", "备注");
    expect(preset.list()).toEqual([{ name: "我的预设", note: "备注", createdBy: "user" }]);
    state = { ...state, "loudness.targetLufs": { value: -14, source: "user", reason: null } };
    preset.load("我的预设");
    expect(state["loudness.targetLufs"]?.value).toBe(-16);
    preset.remove("我的预设");
    expect(preset.list()).toEqual([]);
    expect(() => preset.remove("不存在")).toThrowError(AudioLensError);
    expect(() => preset.save("", "x")).toThrowError(AudioLensError);
  });

  it("重开后识别与对象属性同名的预设，旧记录异常不影响其他预设", () => {
    const storage = new MemoryStorage();
    const key = "audiolens.presets.v1";
    storage.setItem(key, JSON.stringify({ 旧记录: null, 待恢复: { name: 7 } }));
    const open = () => usePreset({ storage, getState: createDefaultState, setState: vi.fn(), getFileName: () => null });
    const first = open();
    expect(() => first.remove("constructor")).toThrowError(AudioLensError);
    first.save("__proto__", "耳机");
    const second = open();
    expect(second.list()).toEqual([{ name: "__proto__", note: "耳机", createdBy: "user" }]);
    second.load("__proto__");
    second.remove("__proto__");
    expect(JSON.parse(storage.getItem(key)!)).toEqual({ 旧记录: null, 待恢复: { name: 7 } });
  });

  it("存储空间不足时保留旧版本，读写异常提供可操作提示", () => {
    const storage = new MemoryStorage();
    const preset = usePreset({ storage, getState: createDefaultState, setState: vi.fn(), getFileName: () => null });
    preset.save("我的音色", "原始版本");
    storage.setItem = () => { throw Error("quota"); };
    expect(() => preset.save("我的音色", "改动")).toThrow("剩余空间");
    expect(preset.list()[0]?.note).toBe("原始版本");
    storage.getItem = () => { throw Error("denied"); };
    expect(() => preset.list()).toThrow("存储权限");
  });

  it("导出当前参数并生成 JSON", async () => {
    const downloads: { blob: Blob; fileName: string }[] = [];
    const preset = usePreset({
      getState: () => createDefaultState(),
      setState: () => undefined,
      getFileName: () => "采访.wav",
      download: (blob, fileName) => downloads.push({ blob, fileName }),
      storage: new MemoryStorage(),
    });
    preset.exportCurrent("采访预设", "清晰");
    expect(downloads[0]?.fileName).toBe("采访-params.json");
    const text = await readBlob(downloads[0]?.blob ?? new Blob([]));
    const parsed = JSON.parse(text) as { name?: string; params?: Record<string, unknown> };
    expect(parsed.name).toBe("采访预设");
    expect(Object.keys(parsed.params ?? {}).length).toBeGreaterThan(60);
    expect(() => preset.exportCurrent("", "")).toThrowError(AudioLensError);
  });

  it("导入 Preset 并把模型来源收敛为用户", async () => {
    let state: ParamState = createDefaultState();
    const preset = usePreset({
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getFileName: () => null,
      storage: new MemoryStorage(),
    });
    const withModel = createDefaultState();
    withModel["loudness.targetLufs"] = { value: -14, source: "model", reason: "更响" };
    const serialized = serializePreset(toPreset(withModel, "导入", "", "model"));
    const file = new File([serialized], "preset.json", { type: "application/json" });
    await preset.importFile(file);
    expect(state["loudness.targetLufs"]?.source).toBe("user");
    expect(Object.values(state).every((entry) => entry.source === "default" || entry.source === "user")).toBe(true);
    await expect(preset.importFile(new File(["not json"], "bad.json"))).rejects.toMatchObject({
      code: "PRESET_INVALID",
    });
    const big = new File(["x"], "big.json");
    Object.defineProperty(big, "size", { value: 1048577 });
    await expect(preset.importFile(big)).rejects.toMatchObject({ code: "PRESET_TOO_LARGE" });
  });

  it("损坏存储与超大 Preset 报错", () => {
    const storage = new MemoryStorage();
    storage.setItem("audiolens.presets.v1", "{");
    const preset = usePreset({
      getState: () => createDefaultState(),
      setState: () => undefined,
      getFileName: () => null,
      storage,
    });
    expect(() => preset.list()).toThrowError(AudioLensError);
    vi.stubGlobal("localStorage", undefined);
    const noStorage = usePreset({
      getState: () => createDefaultState(),
      setState: () => undefined,
      getFileName: () => null,
    });
    expect(() => noStorage.list()).toThrowError(AudioLensError);
    vi.unstubAllGlobals();
  });
});
