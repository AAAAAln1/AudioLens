import { describe, expect, it } from "vitest";
import { measure } from "../../src/core/measure/index";
import { createDefaultState } from "../../src/core/params/defaults";
import type { ParamState } from "../../src/core/params/types";
import { setValue } from "../../src/core/params/store";
import {
  collectTransferables,
  ProcessWorkerSession,
  type ProcessWorkerResponse,
} from "../../src/workers/process.worker";
import { handleMeasureRequest } from "../../src/workers/measure.worker";

const SAMPLE_RATE = 48000;

/** 生成测试信号。 */
function signal(seconds = 0.1): Float32Array[] {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    channel[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  return [channel, channel.slice()];
}

/** 快速参数：关闭重处理阶段。 */
function fastParams(): ParamState {
  let state = createDefaultState();
  state = setValue(state, "eq.enabled", false);
  state = setValue(state, "dynamics.enabled", false);
  state = setValue(state, "loudness.enabled", false);
  state = setValue(state, "filter.deEssEnabled", false);
  return state;
}

/** 等待微任务与计时器。 */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("measure.worker", () => {
  it("返回测量结果", () => {
    const response = handleMeasureRequest({
      type: "measure",
      requestId: "m1",
      samples: signal(0.2),
      sampleRate: SAMPLE_RATE,
    });
    expect(response.type).toBe("result");
    if (response.type === "result") {
      expect(response.requestId).toBe("m1");
      expect(response.measurement.schemaVersion).toBe(1);
    }
  });

  it("非法采样率返回类型化错误", () => {
    const response = handleMeasureRequest({
      type: "measure",
      requestId: "m2",
      samples: signal(0.1),
      sampleRate: 0,
    });
    expect(response.type).toBe("error");
    if (response.type === "error") {
      expect(response.code).toBe("PARAM_INVALID");
    }
  });
});

describe("process.worker", () => {
  it("发送 13 条 progress 与 result", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    await session.handle({
      type: "process",
      requestId: "p1",
      samples: signal(0.1),
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
    });
    const progress = events.filter((event) => event.type === "progress");
    const result = events.find((event) => event.type === "result");
    expect(progress).toHaveLength(13);
    expect(result?.type).toBe("result");
    if (result?.type === "result") {
      expect(result.result.samples[0]).toBeInstanceOf(Float32Array);
      expect(result.result.stages).toHaveLength(13);
    }
  });

  it("abort 消息中止处理并只返回一次 aborted", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    const running = session.handle({
      type: "process",
      requestId: "p2",
      samples: signal(0.5),
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
    });
    await tick();
    await session.handle({ type: "abort", requestId: "p2" });
    await running;
    const aborted = events.filter((event) => event.type === "aborted");
    expect(aborted).toHaveLength(1);
    expect(events.some((event) => event.type === "result")).toBe(false);
  });

  it("新请求终止旧请求", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    const first = session.handle({
      type: "process",
      requestId: "old",
      samples: signal(0.3),
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
    });
    await tick();
    await session.handle({
      type: "process",
      requestId: "new",
      samples: signal(0.1),
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
    });
    await first;
    expect(events.some((event) => event.type === "aborted" && event.requestId === "old")).toBe(true);
    expect(events.some((event) => event.type === "result" && event.requestId === "new")).toBe(true);
  });

  it("未知请求的 abort 也返回 aborted", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    await session.handle({ type: "abort", requestId: "unknown" });
    expect(events[0]?.type).toBe("aborted");
  });

  it("非法参数返回类型化 error", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    const invalid: ParamState = {
      ...fastParams(),
      "loudness.targetLufs": { value: 999, source: "user", reason: null },
    };
    await session.handle({
      type: "process",
      requestId: "bad-params",
      samples: signal(0.05),
      sampleRate: SAMPLE_RATE,
      params: invalid,
    });
    const error = events.find((event) => event.type === "error");
    expect(error?.type).toBe("error");
    if (error?.type === "error") {
      expect(error.code).toBe("PARAM_INVALID");
      expect(error.requestId).toBe("bad-params");
    }
  });

  it("复用 metricsBefore 时竞赛链与产品链都直接返回结果", async () => {
    const samples = signal(0.05);
    const metricsBefore = measure(samples, SAMPLE_RATE);
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    await session.handle({
      type: "process",
      requestId: "p-metrics",
      samples,
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
      metricsBefore,
    });
    await session.handle({
      type: "process",
      requestId: "p-product-metrics",
      samples,
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
      chain: "product",
      metricsBefore,
    });
    expect(events.some((event) => event.type === "result" && event.requestId === "p-metrics")).toBe(true);
    expect(events.some((event) => event.type === "result" && event.requestId === "p-product-metrics")).toBe(true);
    expect(events.filter((event) => event.type === "progress").length).toBeGreaterThan(13);
  });

  it("collectTransferables 返回每个声道的 buffer", () => {
    const [left, right] = signal(0.01);
    const transfer = collectTransferables([left ?? new Float32Array(0), right ?? new Float32Array(0)]);
    expect(transfer).toHaveLength(2);
  });
});
