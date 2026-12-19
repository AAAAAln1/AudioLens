import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";
import { CHAIN_STAGE_COUNTS, PRODUCT_CHAIN } from "../../src/core/process/chain-profile";
import { buildProductChainOptions } from "../../src/core/process/product-options";
import { ProcessWorkerSession, type ProcessWorkerResponse } from "../../src/workers/process.worker";

const SAMPLE_RATE = 48000;

/**
 * 生成双声道测试信号。
 *
 * @param seconds 时长秒
 * @returns 声道
 */
function signal(seconds = 0.05): Float32Array[] {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    channel[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  return [channel, channel.slice()];
}

/**
 * 关闭耗时阶段的参数。
 *
 * @returns 参数状态
 */
function fastParams(): ParamState {
  let state = createDefaultState();
  state = setValue(state, "eq.enabled", false);
  state = setValue(state, "dynamics.enabled", false);
  state = setValue(state, "loudness.enabled", false);
  return state;
}

describe("chain-profile", () => {
  it("产品固定使用 19 段产品链，不存在构建模式分支", () => {
    expect(PRODUCT_CHAIN).toBe("product");
    expect(CHAIN_STAGE_COUNTS).toEqual({ competition: 13, product: 19 });
  });
});

describe("buildProductChainOptions", () => {
  it("自动化关闭时不测量分段", () => {
    const options = buildProductChainOptions(fastParams(), signal(), SAMPLE_RATE, {});
    expect(options.sections).toBeUndefined();
    expect(options.automation).toBeUndefined();
  });

  it("自动化与分段同时开启时提供 sections 与 automation", () => {
    let params = fastParams();
    params = setValue(params, "automation.enabled", true);
    const options = buildProductChainOptions(params, signal(0.2), SAMPLE_RATE, {});
    expect(options.automation?.enabled).toBe(true);
    expect(options.sections?.length).toBeGreaterThan(0);
  });

  it("分段关闭时不提供 automation", () => {
    let params = fastParams();
    params = setValue(params, "automation.enabled", true);
    params = setValue(params, "sections.enabled", false);
    const options = buildProductChainOptions(params, signal(), SAMPLE_RATE, {});
    expect(options.sections).toBeUndefined();
    expect(options.automation).toBeUndefined();
  });
});

describe("process.worker 产品链", () => {
  it("chain=product 输出 19 条 progress 与 19 个阶段", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    await session.handle({
      type: "process",
      requestId: "product-1",
      samples: signal(),
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
      chain: "product",
    });
    const progress = events.filter((event) => event.type === "progress");
    const result = events.find((event) => event.type === "result");
    expect(progress).toHaveLength(19);
    expect(result?.type).toBe("result");
    if (result?.type === "result") {
      expect(result.result.stages).toHaveLength(19);
      expect(result.result.stages[0]?.name).toBe("输入增益与 DC");
      expect(result.result.stages[18]?.name).toBe("输出");
    }
    const first = progress[0];
    expect(first?.type).toBe("progress");
    if (first?.type === "progress") {
      expect(first.totalStages).toBe(19);
    }
  });

  it("未指定 chain 时保持 13 段竞赛链", async () => {
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    await session.handle({
      type: "process",
      requestId: "competition-1",
      samples: signal(),
      sampleRate: SAMPLE_RATE,
      params: fastParams(),
    });
    const progress = events.filter((event) => event.type === "progress");
    expect(progress).toHaveLength(13);
  });
});
