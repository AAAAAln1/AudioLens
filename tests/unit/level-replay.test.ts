import { afterEach, describe, expect, it, vi } from "vitest";
import { measure } from "../../src/core/measure";
import { createDefaultState, setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";
import { InputGainDcStage } from "../../src/core/process/chunk-stages/linear";
import { LevelReplay } from "../../src/core/process/level-replay";
import { processProduct } from "../../src/core/process/product-chain";
import type { ProcessResult } from "../../src/core/process/types";
import {
  collectTransferables,
  ProcessWorkerSession,
  type ProcessWorkerResponse,
} from "../../src/workers/process.worker";

const rate = 48000;
const left = Float32Array.from({ length: 27019 }, (_, i) => (i % 1013 === 0 ? 0.99 : Math.sin(i / 19) * 0.15));
const samples = [left, left.slice().reverse()];
const metricsBefore = measure(samples, rate);
const defaults = createDefaultState();

function compare(actual: ProcessResult, expected: ProcessResult) {
  const { samples: out, ...meta } = actual;
  const { samples: reference, ...expectedMeta } = expected;
  expect(meta).toEqual(expectedMeta);
  expect(out.length).toBe(reference.length);
  out.forEach((channel, i) => {
    expect(Buffer.from(channel.buffer).equals(Buffer.from(reference[i]!.buffer))).toBe(true);
  });
}

function session() {
  const events: ProcessWorkerResponse[] = [];
  const worker = new ProcessWorkerSession((message) => {
    // 模拟真实的跨线程所有权转移，确保下一次命中仍能读取完整的中间 PCM。
    events.push(
      message.type === "result"
        ? structuredClone(message, { transfer: collectTransferables(message.result.samples) })
        : message,
    );
  });
  let id = 0;
  const render = async (params: ParamState, preview = false, audio = samples) => {
    const requestId = String(++id);
    events.length = 0;
    await worker.handle({
      type: "process",
      chain: "product",
      preview,
      requestId,
      sampleRate: rate,
      params,
      metricsBefore,
      samples: audio.map((c) => c.slice()),
    });
    const terminal = events.pop();
    if (terminal?.type !== "result") throw new Error(JSON.stringify(terminal));
    return {
      result: terminal.result,
      progress: events.map((e) => (e.type === "progress" ? [e.stageName, e.completedStages, e.totalStages] : e.type)),
    };
  };
  return { render, worker };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Worker 连续调参", () => {
  it("多次修改末端参数时跳过前段，每次转移结果后与独立渲染逐位一致", async () => {
    const { render } = session();
    const push = vi.spyOn(InputGainDcStage.prototype, "push");
    let params = defaults;
    const initial = await render(params);
    expect(push).toHaveBeenCalled();
    for (const [key, value] of [
      ["loudness.targetLufs", -24],
      ["loudness.targetLufs", -14],
      ["loudness.targetTruePeakDbtp", -4],
      ["peak.clipMix", 0.5],
      ["peak.limiterMarginDb", 1.1],
    ] as const) {
      params = setValue(params, key, value);
      push.mockClear();
      const next = await render(params);
      expect(push).not.toHaveBeenCalled();
      expect(next.progress).toEqual(initial.progress);
      compare(next.result, await processProduct(samples, rate, params, { metricsBefore }));
    }
  });

  it("相同长度且测量相同的另一份 PCM、试听切换和上游参数都需要完整处理", async () => {
    const { render } = session();
    const push = vi.spyOn(InputGainDcStage.prototype, "push");
    const changed = samples.map((c) => c.slice());
    changed[1]![137] = -0.23;
    await render(defaults);
    push.mockClear();
    const actual = await render(defaults, false, changed);
    expect(push).toHaveBeenCalled();
    compare(actual.result, await processProduct(changed, rate, defaults, { metricsBefore }));
    for (const preview of [true, false]) {
      push.mockClear();
      await render(defaults, preview, changed);
      expect(push).toHaveBeenCalled();
    }
    let params = defaults;
    for (const [key, value] of [
      ["peak.declip", false],
      ["eq.enabled", false],
      ["filter.lowPassEnabled", true],
      ["dynamics.thresholdDb", -25],
      ["denoise.enabled", true],
      ["loudness.normalize", false],
      ["loudness.normalize", true],
    ] as const) {
      params = setValue(params, key, value);
      push.mockClear();
      const next = await render(params, false, changed);
      expect(push).toHaveBeenCalled();
      compare(next.result, await processProduct(changed, rate, params, { metricsBefore }));
    }
  });

  it("取消、异常与摘要不可用时释放缓存并允许重试", async () => {
    const { render, worker } = session();
    const push = vi.spyOn(InputGainDcStage.prototype, "push");
    await render(defaults);
    const pending = render(defaults);
    await worker.handle({ type: "abort", requestId: "2" });
    await expect(pending).rejects.toThrow(/aborted/);
    push.mockClear();
    await render(defaults);
    expect(push).toHaveBeenCalled();
    await expect(render(defaults, false, [left, left.subarray(1)])).rejects.toThrow(/PARAM_INVALID/);
    push.mockClear();
    await render(defaults);
    expect(push).toHaveBeenCalled();
    vi.stubGlobal("crypto", undefined);
    push.mockClear();
    const result = await render(defaults);
    expect(push).toHaveBeenCalled();
    compare(result.result, await processProduct(samples, rate, defaults, { metricsBefore }));
  });

  it("密集链保留不规则块的进度、警告与尾部，重测和改变分块会使缓存失效", async () => {
    const replay = new LevelReplay(false);
    const push = vi.spyOn(InputGainDcStage.prototype, "push");
    let params = defaults;
    for (const id of ["transient", "saturation", "denoise", "dereverb", "dynamicEq", "stereo"]) {
      params = setValue(params, `${id}.enabled`, true);
    }
    const options = { metricsBefore, chunkSamples: 3031 };
    await processProduct(samples, rate, params, { ...options, replay });
    params = setValue(params, "loudness.targetLufs", -20);
    push.mockClear();
    const progress: string[] = [];
    const expected: string[] = [];
    const result = await processProduct(samples, rate, params, {
      ...options,
      replay,
      onStage: (e) => progress.push(`${e.stageName}/${e.completedStages}/${e.chunkIndex}`),
    });
    expect(push).not.toHaveBeenCalled();
    compare(
      result,
      await processProduct(samples, rate, params, {
        ...options,
        onStage: (e) => expected.push(`${e.stageName}/${e.completedStages}/${e.chunkIndex}`),
      }),
    );
    expect(progress).toEqual(expected);
    push.mockClear();
    await processProduct(samples, rate, params, { ...options, replay, chunkSamples: 4049 });
    expect(push).toHaveBeenCalled();
    push.mockClear();
    await processProduct(samples, rate, params, {
      replay,
      chunkSamples: 4049,
      metricsBefore: { ...metricsBefore, peakDb: -1 },
    });
    expect(push).toHaveBeenCalled();
  });
});
