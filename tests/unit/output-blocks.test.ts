import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryAudioSource } from "../../src/core/audio/AudioSource";
import { measure } from "../../src/core/measure";
import { createDefaultState, setValue } from "../../src/core/params/store";
import { OutputBlocks } from "../../src/core/process/level-replay";
import { processProduct } from "../../src/core/process/product-chain";
import { planProduct } from "../../src/core/process/product-plan";

// 用短夹具覆盖超预算分支，正式的 96 MiB 分界另用独立进程基准验证。
vi.mock("../../src/core/process/level-replay", async (original) => ({
  ...(await original<typeof import("../../src/core/process/level-replay")>()),
  MAX_REPLAY_BYTES: 1024,
}));

afterEach(() => vi.restoreAllMocks());

describe("借用最终输出缓冲", () => {
  it("保留空块、块边界与共享视图，拒绝不完整或溢出写入", () => {
    const channel = new Float32Array(5);
    const target = new OutputBlocks([channel]);
    target.push([new Float32Array(0)]);
    target.push([Float32Array.of(1, 2)]);
    expect(() => target.finish()).toThrow(/长度/);
    expect(() => target.push([new Float32Array(4)])).toThrow(/长度/);
    expect(() => target.push([new Float32Array(3), new Float32Array(3)])).toThrow(/声道/);
    target.push([Float32Array.of(3, 4, 5)]);
    target.finish();
    expect(target.blocks.map((b) => b[0]?.length)).toEqual([0, 2, 3]);
    expect(target.blocks[2]![0]!.buffer).toBe(channel.buffer);
    channel[0] = 0;
    expect(Array.from(target.blocks[2]![0]!)).toEqual([3, 4, 5]);
  });

  it.each([false, true])("分块写回对照逐遍渲染，峰值重试 %s", async (retry) => {
    const rate = 44100;
    const left = Float32Array.from({ length: 27173 }, (_, i) => Math.sin(i / 11) * 0.22);
    const audio = [left, left.slice().reverse()];
    const original = audio.map((c) => c.slice());
    const metricsBefore = measure(audio, rate);
    let params = createDefaultState();
    if (retry) {
      params = setValue(params, "loudness.normalize", false);
      params = setValue(params, "loudness.targetTruePeakDbtp", -6);
      params = setValue(params, "peak.clipMix", 0);
    } else {
      for (const id of ["denoise", "dereverb", "transient", "saturation", "stereo"]) {
        params = setValue(params, `${id}.enabled`, true);
      }
      params = setValue(params, "transient.attackDb", 2);
    }
    const options = { chunkSamples: 2701, metricsBefore };
    const write = vi.spyOn(OutputBlocks.prototype, "finish");
    const events: string[] = [];
    const expectedEvents: string[] = [];
    const { samples, ...actual } = await processProduct(audio, rate, params, {
      ...options,
      onStage: (e) => events.push(`${e.stageName}/${e.completedStages}/${e.chunkIndex}`),
    });
    expect(write).toHaveBeenCalled();
    const source = new MemoryAudioSource(original, rate, "reference");
    const { samples: reference, ...expected } = await processProduct(source, rate, params, {
      ...options,
      onStage: (e) => expectedEvents.push(`${e.stageName}/${e.completedStages}/${e.chunkIndex}`),
    });
    if (retry) {
      const { plan } = await planProduct({ input: audio, sampleRate: rate, params, ...options, collectOutput: true });
      expect(plan.envelope?.gains.some((gain) => gain < 1)).toBe(true);
      expect(actual.metricsAfter.truePeakDbtp).toBeLessThanOrEqual(-6);
    }
    expect(actual).toEqual(expected);
    expect(events).toEqual(expectedEvents);
    for (let i = 0; i < audio.length; i++) {
      expect(Buffer.from(audio[i]!.buffer).equals(Buffer.from(original[i]!.buffer))).toBe(true);
      expect(Buffer.from(samples[i]!.buffer).equals(Buffer.from(reference[i]!.buffer))).toBe(true);
    }
  });
});
