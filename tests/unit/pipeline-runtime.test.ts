// @vitest-environment node
/**
 * 流水线运行时的流式分支：导入、诊断、处理、预览与错误恢复。
 */
import { describe, expect, it, vi } from "vitest";
import { ref, watch } from "vue";
import { useAgentBridge } from "../../src/app/useAgentBridge";
import { runDirectLoop, verifyStreamOutput } from "../../src/core/agent/direct";
import { resolveGoal } from "../../src/core/agent/goals";
import { MemoryAudioSource } from "../../src/core/audio/AudioSource";
import { assessCapacity } from "../../src/core/audio/import-budget";
import { measure } from "../../src/core/measure/index";
import { usePipeline } from "../../src/app/usePipeline";
import type { DecodedAudio } from "../../src/app/audio-decode";
import type { MeasureFn, ProcessFn } from "../../src/app/audio-jobs";

const SR = 48000;

function bridge(pipeline: ReturnType<typeof usePipeline>, recordHistory = vi.fn()) {
  return useAgentBridge({ pipeline, selection: ref(null), recordHistory });
}

/**
 * 生成测试声道。
 *
 * @param frames 帧数
 * @returns 声道
 */
function channels(frames: number): Float32Array[] {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * i) / SR);
    left[i] = value;
    right[i] = -value;
  }
  return [left, right];
}

/**
 * 构造流式解码结果。
 *
 * @param frames 帧数
 * @returns 解码结果
 */
function streamed(frames = 4800): DecodedAudio {
  const samples = channels(frames);
  const verdict = assessCapacity({
    totalSamples: frames,
    channels: 2,
    sampleRate: SR,
    fileBytes: frames * 6,
    streamingAvailable: true,
    budget: { availableBytes: 64 * 1024 },
  });
  return {
    sampleRate: SR,
    channels: 2,
    samplesPerChannel: frames,
    samples: [],
    mode: "streaming",
    source: new MemoryAudioSource(samples, SR, "stream.wav"),
    verdict,
    longAudio: true,
  };
}

/** 真实测量函数（流式分支不使用注入的 measure）。 */
const realMeasure: MeasureFn = async (samples, sampleRate) => measure(samples, sampleRate);

describe("pipeline-runtime 渲染复用", () => {
  async function setup() {
    const samples = channels(480);
    const metrics = await measure(samples, SR);
    const render = vi.fn<ProcessFn>(async () => ({
      samples: samples.map((channel) => channel.slice()),
      sampleRate: SR,
      metricsBefore: metrics,
      metricsAfter: metrics,
      stages: [],
      warnings: [],
      deterministicFingerprint: "0123456789abcdef",
    }));
    const pipeline = usePipeline({
      decodeFile: async () => ({
        samples,
        sampleRate: SR,
        samplesPerChannel: 480,
        channels: 2,
        source: new MemoryAudioSource(samples, SR, "voice.wav"),
        mode: "memory",
        longAudio: false,
        verdict: assessCapacity({
          totalSamples: 480,
          channels: 2,
          sampleRate: SR,
          fileBytes: 1920,
          streamingAvailable: false,
        }),
      }),
      measure: async () => metrics,
      process: render,
    });
    await pipeline.loadFile(new File(["test"], "voice.wav"));
    return { pipeline, render };
  }

  it("预取消不写历史、参数或发布缓存", async () => {
    const { pipeline, render } = await setup();
    await pipeline.applyParams();
    const state = pipeline.state.value;
    const id = pipeline.identity.resultId.value;
    const history = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const params = pipeline.mergeParams({ "loudness.targetLufs": -18 });
    await expect(bridge(pipeline, history).applyAgentParams(params, controller.signal)).rejects.toMatchObject({
      code: "PROCESS_ABORTED",
    });
    expect(await pipeline.applyParams({ params, signal: controller.signal })).toEqual({
      cancelled: true,
      result: null,
    });
    expect(history).not.toHaveBeenCalled();
    expect(pipeline.state.value).toBe(state);
    expect(pipeline.identity.resultId.value).toBe(id);
    expect(render).toHaveBeenCalledTimes(1);
    pipeline.reset();
  });

  it("外部取消传到处理器，迟到结果不覆盖下一轮，移除监听", async () => {
    const { pipeline, render } = await setup();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = bridge(pipeline).applyAgentParams(pipeline.state.value.params, controller.signal);
    const inner = render.mock.calls[0]?.[3]?.signal;
    controller.abort();
    expect(inner?.aborted).toBe(true);
    expect(pipeline.state.value).toMatchObject({ stage: "ready", progress: null });
    const next = pipeline.applyParams();
    await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect((await next).result).toBe(pipeline.state.value.processResult);
    expect(pipeline.state.value.stage).toBe("done");
    pipeline.reset();
  });

  it("手动取消后旧信号迟到，不终止正在处理的新任务", async () => {
    const { pipeline, render } = await setup();
    const controller = new AbortController();
    const old = bridge(pipeline).applyAgentParams(pipeline.state.value.params, controller.signal);
    pipeline.cancelProcessing();
    const next = pipeline.applyParams();
    controller.abort();
    expect(render.mock.calls[1]?.[3]?.signal?.aborted).toBe(false);
    await expect(old).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect((await next).result).toBe(pipeline.state.value.processResult);
    expect(pipeline.identity.resultId.value).toBe(1);
    pipeline.reset();
  });

  it("同步观察者在结果写入时取消，不发布旧结果或报告", async () => {
    const { pipeline } = await setup();
    const controller = new AbortController();
    const result = () => pipeline.state.value.processResult;
    const stop = watch(result, () => controller.abort(), { flush: "sync" });
    const pending = bridge(pipeline).applyAgentParams(pipeline.state.value.params, controller.signal);
    await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    stop();
    expect(pipeline.state.value).toMatchObject({ stage: "ready", processResult: null, verifyReport: null });
    expect(pipeline.identity.resultId.value).toBe(0);
    pipeline.reset();
  });

  it("真实内存音源拒绝截短的第二声道", async () => {
    const { pipeline, render } = await setup();
    const process = render.getMockImplementation()!;
    render.mockImplementationOnce(async (...args) => ({
      ...(await process(...args)),
      samples: [new Float32Array(480), new Float32Array(479)],
    }));
    await expect(bridge(pipeline).applyAgentParams(pipeline.state.value.params)).rejects.toMatchObject({
      code: "PROCESS_OUTPUT_INVALID",
    });
    await expect(bridge(pipeline).applyAgentParams(pipeline.state.value.params)).resolves.toBeTruthy();
    expect(render).toHaveBeenCalledTimes(2);
    pipeline.reset();
  });

  it.each([true, false])("同模式复用并重新发布，切换模式重新渲染，首次试听为 %s", async (preview) => {
    const { pipeline, render } = await setup();
    const first = await pipeline.applyParams({ preview });
    const report = pipeline.state.value.verifyReport;
    const id = pipeline.identity.resultId.value;
    const again = await pipeline.applyParams({ preview, params: { ...pipeline.state.value.params } });
    expect(render).toHaveBeenCalledTimes(1);
    expect(again.result).toBe(first.result);
    expect(pipeline.state.value.verifyReport).toBe(report);
    expect(pipeline.identity.resultId.value).toBe(id + 1);
    expect(pipeline.identity.canExport.value).toBe(!preview);
    const switched = await pipeline.applyParams({ preview: !preview });
    expect(render).toHaveBeenCalledTimes(2);
    expect(switched.result).not.toBe(first.result);
    expect(pipeline.identity.canExport.value).toBe(preview);
    pipeline.reset();
  });

  it.each(["过期", "存在错误", "缺少验证报告", "结果被替换", "声道截断", "参数变化"])(
    "%s 时即使仍在 done 阶段也必须重新渲染",
    async (reason) => {
      const { pipeline, render } = await setup();
      const { result } = await pipeline.applyParams();
      if (!result) throw new Error("未生成处理结果");
      // 单独破坏一个复用条件，避免常规参数更新同时清空缓存而掩盖判断缺失。
      const state = pipeline.state.value;
      switch (reason) {
        case "过期":
          pipeline.state.value = { ...state, resultStale: true };
          break;
        case "存在错误":
          pipeline.state.value = { ...state, error: { code: "WORKER_ERROR", message: "处理失败" } };
          break;
        case "缺少验证报告":
          pipeline.state.value = { ...state, verifyReport: null };
          break;
        case "结果被替换":
          pipeline.state.value = { ...state, processResult: { ...result } };
          break;
        case "声道截断":
          result.samples[0] = new Float32Array(479);
          break;
        case "参数变化":
          pipeline.state.value = { ...state, params: pipeline.mergeParams({ "loudness.targetLufs": -18 }) };
          break;
      }
      const next = await pipeline.applyParams();
      expect(render).toHaveBeenCalledTimes(2);
      expect(next.result).not.toBe(result);
      expect(pipeline.identity.canExport.value).toBe(true);
      pipeline.reset();
    },
  );

  it("调参后撤销也不恢复已丢弃的结果，同名文件重新导入后独立渲染", async () => {
    const { pipeline, render } = await setup();
    const original = pipeline.state.value.params;
    await pipeline.applyParams();
    pipeline.updateParam("loudness.targetLufs", -18);
    expect(pipeline.state.value).toMatchObject({
      stage: "ready",
      resultStale: true,
      processResult: null,
      verifyReport: null,
    });
    expect(pipeline.identity.canExport.value).toBe(false);
    await pipeline.applyParams({ params: original });
    expect(render).toHaveBeenCalledTimes(2);
    await pipeline.loadFile(new File(["next"], "voice.wav"));
    await pipeline.applyParams();
    expect(render).toHaveBeenCalledTimes(3);
    pipeline.reset();
  });
});

describe("usePipeline 流式分支", () => {
  it("直接执行透传信号并接受真实流式 WAV，拒绝伪造和截断产物", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(2400) });
    try {
      await pipeline.loadFile(new File(["test"], "stream.wav"));
      const agent = bridge(pipeline);
      const applyParams = vi.fn(agent.applyAgentParams);
      const { signal } = new AbortController();
      const goal = resolveGoal(
        {
          goal: "repair",
          target: "loudness",
          constraints: [],
          scope: "full",
          sectionId: null,
          rangeStartSample: null,
          rangeEndSample: null,
          referenceId: null,
          userText: "响度 -16 LUFS",
        },
        pipeline.state.value.params,
      );
      const outcome = await runDirectLoop({
        signal,
        goal,
        maxIterations: 1,
        initialPatch: { "loudness.targetLufs": -15 },
        host: {
          getParams: () => pipeline.state.value.params,
          getResultFingerprint: agent.getAgentResultFingerprint,
          applyParams,
          restoreParams: agent.restoreAgentParams,
          nextTransactionId: () => "stream-1",
          now: () => new Date(0).toISOString(),
        },
      });
      expect(applyParams.mock.calls[0]?.[1]).toBe(signal);
      expect(outcome.transactions).toHaveLength(1);
      const result = pipeline.state.value.processResult;
      const output = pipeline.getProcessedAudio();
      if (!result || !output) throw new Error("缺少产物");
      expect(result.samples).toHaveLength(0);
      for (const blob of [new Blob(), new Blob([new Uint8Array(output.blob.size)]), output.blob.slice(0, -1)]) {
        await expect(verifyStreamOutput(result, blob, output.bitDepth)).rejects.toMatchObject({
          code: "PROCESS_OUTPUT_INVALID",
        });
      }
      vi.spyOn(pipeline, "getProcessedAudio").mockReturnValueOnce(null);
      await expect(agent.applyAgentParams(pipeline.state.value.params)).rejects.toMatchObject({
        code: "PROCESS_OUTPUT_INVALID",
      });
    } finally {
      pipeline.reset();
    }
  });

  it.each([false, true])("读取 WAV 头时取消不发布结果，复用缓存=%s", async (cached) => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(2400) });
    await pipeline.loadFile(new File(["test"], "stream.wav"));
    if (cached) await pipeline.applyParams();
    const before = pipeline.state.value;
    const id = pipeline.identity.resultId.value;
    const controller = new AbortController();
    const read = Blob.prototype.arrayBuffer;
    const spy = vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(function (this: Blob) {
      if (this.size === 44) controller.abort();
      return read.call(this);
    });
    try {
      await expect(bridge(pipeline).applyAgentParams(before.params, controller.signal)).rejects.toMatchObject({
        code: "PROCESS_ABORTED",
      });
      expect(pipeline.identity.resultId.value).toBe(id);
      expect(pipeline.state.value.stage).toBe(before.stage);
      expect(pipeline.state.value.processResult).toBe(before.processResult);
      expect(pipeline.getProcessedAudio()).toBe(before.processedAudio);
    } finally {
      spy.mockRestore();
      pipeline.reset();
    }
  });

  it("流式取消后不发布 WAV 或结果", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(2400) });
    await pipeline.loadFile(new File(["test"], "stream.wav"));
    const controller = new AbortController();
    const pending = pipeline.applyParams({ signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ cancelled: true, result: null });
    expect(pipeline.state.value).toMatchObject({ stage: "ready", processedAudio: null, processResult: null });
    pipeline.reset();
  });

  it("复用非空流式产物，Blob 为空时重新生成并更新 URL", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(2400) });
    try {
      await pipeline.loadFile(new File(["test"], "stream.wav"));
      const first = await pipeline.applyParams();
      const audio = pipeline.getProcessedAudio();
      if (!audio) throw new Error("缺少流式产物");
      const again = await pipeline.applyParams();
      expect(again.result).toBe(first.result);
      expect(pipeline.getProcessedAudio()).toBe(audio);
      pipeline.state.value = { ...pipeline.state.value, processedAudio: { ...audio, blob: new Blob() } };
      const rebuilt = await pipeline.applyParams();
      expect(rebuilt.result).not.toBe(first.result);
      expect(pipeline.getProcessedAudio()?.blob.size).toBeGreaterThan(44);
      expect(pipeline.getProcessedUrl()).not.toBe(audio.url);
    } finally {
      pipeline.reset();
    }
  });

  it("流式导入完成测量与诊断，并暴露来源与峰值", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(4800), measure: realMeasure });
    await pipeline.loadFile(new File([new Uint8Array(4)], "stream.wav", { type: "audio/wav" }));
    expect(pipeline.state.value.stage).toBe("ready");
    expect(pipeline.state.value.audioInfo?.mode).toBe("streaming");
    expect(pipeline.state.value.audioInfo?.longAudio).toBe(true);
    expect(pipeline.state.value.audioInfo?.capacityLabel).toContain("流式分块");
    expect(pipeline.state.value.measurement?.samplesPerChannel).toBe(4800);
    expect(pipeline.state.value.diagnosis).not.toBeNull();
    expect(pipeline.getAudioSource()).not.toBeNull();
    expect(pipeline.getOriginalPeaks()?.length).toBe(4800);
    expect(pipeline.getOriginalChannels()).toHaveLength(0);
    expect(pipeline.getProcessedChannels()).toHaveLength(0);
    expect(pipeline.getProcessedUrl()).toBeNull();
    expect(pipeline.getProcessedAudio()).toBeNull();
    pipeline.reset();
    expect(pipeline.getAudioSource()).toBeNull();
  }, 60000);

  it("流式预览只处理窗口范围", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(4800), measure: realMeasure });
    await pipeline.loadFile(new File([new Uint8Array(4)], "stream.wav"));
    const preview = await pipeline.previewWithPatch({ "loudness.targetLufs": -18 });
    expect(preview.metricsAfter.samplesPerChannel).toBe(4800);
    expect(pipeline.state.value.processResult).toBeNull();
    pipeline.reset();
  }, 120000);

  it("流式处理写入 processedAudio，结果不驻留声道", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(2400), measure: realMeasure });
    await pipeline.loadFile(new File([new Uint8Array(4)], "stream.wav"));
    const outcome = await pipeline.applyParams({});
    expect(outcome.cancelled).toBe(false);
    expect(outcome.result?.samples).toHaveLength(0);
    expect(pipeline.state.value.stage).toBe("done");
    const processed = pipeline.getProcessedAudio();
    expect(processed?.blob.size).toBeGreaterThan(44);
    expect(processed?.totalSamples).toBe(2400);
    expect(pipeline.getProcessedPeaks()?.length).toBe(2400);
    expect(pipeline.getProcessedUrl()).not.toBeNull();
    expect(pipeline.state.value.verifyReport).not.toBeNull();
    pipeline.reset();
    expect(pipeline.getProcessedUrl()).toBeNull();
  }, 120000);

  it("重新诊断走流式测量", async () => {
    const pipeline = usePipeline({ decodeFile: async () => streamed(2400), measure: realMeasure });
    await pipeline.loadFile(new File([new Uint8Array(4)], "stream.wav"));
    // 从 ready 回到 idle（与用户点击“重新诊断”后的状态一致）。
    pipeline.state.value = { ...pipeline.state.value, stage: "idle" };
    await pipeline.runDiagnosis();
    expect(pipeline.state.value.stage).toBe("ready");
    expect(pipeline.state.value.measurement?.samplesPerChannel).toBe(2400);
    pipeline.reset();
  }, 60000);

  it("解码结果缺少新字段时按整段模式兜底", async () => {
    const legacy = {
      sampleRate: SR,
      channels: 2,
      samplesPerChannel: 480,
      samples: channels(480),
    } as unknown as DecodedAudio;
    const pipeline = usePipeline({ decodeFile: async () => legacy, measure: realMeasure });
    await pipeline.loadFile(new File([new Uint8Array(4)], "legacy.wav"));
    expect(pipeline.state.value.stage).toBe("ready");
    expect(pipeline.state.value.audioInfo?.mode).toBe("memory");
    expect(pipeline.state.value.audioInfo?.longAudio).toBe(false);
    expect(pipeline.state.value.audioInfo?.capacityLabel).toContain("MB");
    expect(pipeline.getOriginalChannels()).toHaveLength(2);
    pipeline.reset();
  }, 60000);

  it("声道非法或解码失败进入 error，可再次导入恢复", async () => {
    let mode: "bad" | "ok" | "throw" = "bad";
    const pipeline = usePipeline({
      decodeFile: async () => {
        if (mode === "throw") {
          throw new Error("decode failed");
        }
        const decoded = streamed(480);
        return mode === "bad" ? { ...decoded, channels: 3 } : decoded;
      },
      measure: realMeasure,
    });
    const error = await pipeline.loadFile(new File([new Uint8Array(4)], "a.wav")).catch((reason: unknown) => reason);
    expect((error as { code: string }).code).toBe("UNSUPPORTED_FORMAT");
    expect(pipeline.state.value.stage).toBe("error");
    mode = "throw";
    const decodeError = await pipeline
      .loadFile(new File([new Uint8Array(4)], "b.wav"))
      .catch((reason: unknown) => reason);
    expect((decodeError as { code: string }).code).toBe("DECODE_FAILED");
    mode = "ok";
    await pipeline.loadFile(new File([new Uint8Array(4)], "c.wav"));
    expect(pipeline.state.value.stage).toBe("ready");
    pipeline.reset();
  }, 60000);
});
it("流式失效释放一次，格式变更不能把旧 Blob 当新编码导出", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const download = vi.fn();
  try {
    const p = usePipeline({ decodeFile: async () => streamed(2400), download });
    await p.loadFile(new File(["test"], "voice.wav"));
    await p.applyParams();
    const u = p.getProcessedUrl();
    expect(u).toBeTruthy();
    p.exportWav();
    p.updateParam("output.bitDepth", "16");
    expect(() => p.exportWav()).toThrow();
    expect(() => p.exportParams()).toThrow();
    p.reset();
    await Promise.resolve();
    expect(revoke.mock.calls.filter(([url]) => url === u)).toHaveLength(1);
    expect(download).toHaveBeenCalledTimes(1);
  } finally {
    revoke.mockRestore();
  }
});
