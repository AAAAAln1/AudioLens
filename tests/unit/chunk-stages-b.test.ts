// @vitest-environment node
/**
 * 分块阶段单测（B）：Declip/De-click、De-esser/瞬态/饱和、闭环 EQ。
 */
import { describe, expect, it } from "vitest";
import { DeclipStage, DeClickStage, type DeclipPlan } from "../../src/core/process/chunk-stages/linear-repair";
import { DeEsserStage, SaturationStage, TransientStage } from "../../src/core/process/chunk-stages/color-stages";
import { EqStage, renderBlock } from "../../src/core/process/chunk-stages/eq-stage";
import type { StageContext } from "../../src/core/process/chunked";

const SR = 48000;

/**
 * 阶段上下文。
 *
 * @param totalSamples 总采样
 * @param channels 声道
 * @returns 上下文
 */
function ctx(totalSamples: number, channels = 1): StageContext {
  return { sampleRate: SR, channelCount: channels, totalSamples, inputStartSample: 0 };
}

/**
 * 生成带削波 run 的信号。
 *
 * @param length 长度
 * @param run 削波长度
 * @returns 信号
 */
function clipped(length: number, run: number): Float32Array {
  const samples = new Float32Array(length);
  for (let i = 10; i < Math.min(length, 10 + run); i += 1) {
    samples[i] = 1;
  }
  return samples;
}

const declipPlan = (overrides: Partial<DeclipPlan> = {}): DeclipPlan => ({
  mode: "cubic",
  maxRun: 64,
  arOrder: 8,
  blend: 1,
  clippingLevel: 0.9985,
  ...overrides,
});

describe("DeclipStage", () => {
  it("cubic 模式修复短 run 且总长一致", () => {
    const stage = new DeclipStage(declipPlan(), 1);
    const first = stage.push([clipped(100, 8)], ctx(200), null);
    const flushed = stage.flush(first.state, ctx(200));
    const total = (first.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0);
    expect(total).toBe(100);
    const values = [...Array.from(first.output[0] ?? []), ...Array.from(flushed.output[0] ?? [])];
    expect(values.every((value) => Math.abs(value) <= 1)).toBe(true);
  });

  it("AR 模式与跨块状态接力", () => {
    const stage = new DeclipStage(declipPlan({ mode: "ar" }), 1);
    const input = clipped(200, 8);
    const first = stage.push([input.subarray(0, 120)], ctx(200), null);
    const second = stage.push([input.subarray(120)], ctx(200), first.state);
    const flushed = stage.flush(second.state, ctx(200));
    const total = (first.output[0]?.length ?? 0) + (second.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0);
    expect(total).toBe(200);
  });

  it("超长 run 跳过修复并给出警告", () => {
    const stage = new DeclipStage(declipPlan({ maxRun: 16 }), 1);
    const emitted = stage.push([clipped(100, 40)], ctx(100), null);
    expect(emitted.warnings).toContain("DECLIP_SKIPPED_LONG_RUN");
    const flushed = stage.flush(emitted.state, ctx(100));
    expect((emitted.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0)).toBe(100);
  });

  it("null 状态与损坏状态回退为空历史", () => {
    const stage = new DeclipStage(declipPlan(), 2);
    const emitted = stage.push([clipped(20, 4), clipped(20, 4)], ctx(20, 2), {
      moduleId: "declip",
      data: { states: "bad" },
    });
    expect(emitted.output).toHaveLength(2);
    const flushed = stage.flush(null, ctx(20, 2));
    expect(flushed.output).toHaveLength(2);
  });

  it("状态包含历史与未完成 run 时：push 续接、flush 收尾", () => {
    const stage = new DeclipStage(declipPlan({ maxRun: 64 }), 1);
    const state = {
      moduleId: "declip",
      data: {
        states: [
          {
            history: new Float32Array([0.1, 0.2]),
            run: [0.4, 0.5],
            inRun: true,
            count: 2,
          },
        ],
      },
    };
    const emitted = stage.push([clipped(40, 4)], ctx(80), state);
    expect(emitted.state.moduleId).toBe("declip");
    const flushed = stage.flush(emitted.state, ctx(80));
    const total = (emitted.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0);
    // 状态中的未完成 run 会在首个非削波样本处收尾，因此输出比输入多 2 个。
    expect(total).toBe(42);
  });

  it("AR 模式使用历史样本估计系数；长 run 直接透传", () => {
    const stage = new DeclipStage(declipPlan({ mode: "ar", maxRun: 16 }), 1);
    const input = new Float32Array(120);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = 0.1 * Math.sin((2 * Math.PI * 200 * i) / SR);
    }
    for (let i = 40; i < 80; i += 1) {
      input[i] = 1;
    }
    const emitted = stage.push([input], ctx(120), null);
    expect(emitted.warnings).toContain("DECLIP_SKIPPED_LONG_RUN");
    const flushed = stage.flush(emitted.state, ctx(120));
    expect((emitted.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0)).toBe(120);
  });

  it("多声道队列按最短长度输出", () => {
    const stage = new DeclipStage(declipPlan(), 2);
    const left = clipped(30, 4);
    const right = clipped(30, 4);
    const first = stage.push([left.subarray(0, 20), right.subarray(0, 20)], ctx(30, 2), null);
    const second = stage.push([left.subarray(20), right.subarray(20)], ctx(30, 2), first.state);
    const flushed = stage.flush(second.state, ctx(30, 2));
    const total = (first.output[0]?.length ?? 0) + (second.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0);
    expect(total).toBe(30);
    expect(first.output[1]?.length).toBe(first.output[0]?.length ?? 0);
  });

  it("缺失声道时队列按最短长度输出（空）", () => {
    const stage = new DeclipStage(declipPlan(), 2);
    const emitted = stage.push([clipped(10, 2)], ctx(10, 2), null);
    expect(emitted.output.map((channel) => channel.length)).toEqual([0, 0]);
  });

  it("flush 时未完成 run 使用历史末值收尾", () => {
    const stage = new DeclipStage(declipPlan(), 1);
    const emitted = stage.flush(
      {
        moduleId: "declip",
        data: { states: [{ history: Float32Array.from([0.2]), run: [1, 1], inRun: true, count: 1 }] },
      },
      ctx(10),
    );
    expect(emitted.output[0]?.length).toBe(2);
    expect(emitted.warnings).toEqual([]);
  });

  it("AR 模式在有历史信号时估计系数并修复", () => {
    const stage = new DeclipStage(declipPlan({ mode: "ar", maxRun: 64 }), 1);
    const input = new Float32Array(240);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = 0.2 * Math.sin((2 * Math.PI * 300 * i) / SR);
    }
    for (let i = 120; i < 128; i += 1) {
      input[i] = 1;
    }
    const emitted = stage.push([input], ctx(240), null);
    expect(emitted.warnings).toEqual([]);
    const flushed = stage.flush(emitted.state, ctx(240));
    expect((emitted.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0)).toBe(240);
  });
});

describe("DeClickStage", () => {
  it("5 点中值修复尖峰并在 flush 输出尾部", () => {
    const stage = new DeClickStage(1);
    const spike = Float32Array.from([0, 0, 0, 1, 0, 0, 0]);
    const emitted = stage.push([spike], ctx(7), null);
    expect(emitted.warnings?.[0]).toContain("DE_CLICKED_");
    const flushed = stage.flush(emitted.state, ctx(7));
    expect((emitted.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0)).toBe(7);
    expect(flushed.output[0]?.length).toBe(2);
  });

  it("状态缺失时可继续处理", () => {
    const stage = new DeClickStage(1);
    const emitted = stage.push([new Float32Array([0, 0, 0, 0])], ctx(4), null);
    expect(emitted.warnings).toEqual([]);
    expect(stage.flush(null, ctx(4)).output).toEqual([]);
  });

  it("跨块保留未处理尾部并在 flush 输出", () => {
    const stage = new DeClickStage(1);
    const first = stage.push([Float32Array.from([0, 0, 0, 1])], ctx(8), null);
    const second = stage.push([Float32Array.from([0, 0, 0, 0])], ctx(8), first.state);
    const flushed = stage.flush(second.state, ctx(8));
    const total = (first.output[0]?.length ?? 0) + (second.output[0]?.length ?? 0) + (flushed.output[0]?.length ?? 0);
    expect(total).toBe(8);
    expect(flushed.output[0]?.length).toBe(2);
    const withPending = stage.push([Float32Array.from([0, 0, 1, 0, 0, 0])], ctx(8), {
      moduleId: "de-click",
      data: { pending: [Float32Array.from([0, 0, 1, 0])], counts: [1] },
    });
    const tail = stage.flush(withPending.state, ctx(8));
    expect(tail.output[0]?.length).toBe(2);
  });

  it("pending 不是数组时按空缓冲处理", () => {
    const stage = new DeClickStage(1);
    const emitted = stage.push([Float32Array.from([0, 0, 0, 0])], ctx(4), {
      moduleId: "de-click",
      data: { pending: "bad", counts: ["bad"] },
    });
    expect(emitted.output[0]?.length).toBe(0);
    const flushed = stage.flush({ moduleId: "de-click", data: { pending: new Float32Array([1]), counts: [] } }, ctx(4));
    expect(flushed.output).toEqual([]);
  });
});

describe("色彩阶段", () => {
  it("De-esser 关闭时直通；开启时对高频触发衰减", () => {
    const settings = {
      enabled: true,
      frequencyHz: 6500,
      q: 1,
      thresholdDb: -60,
      rangeDb: -6,
      attackSamples: 4,
      releaseSamples: 40,
      mode: "split" as const,
    };
    const disabled = new DeEsserStage({ ...settings, enabled: false }, SR, 1);
    expect(disabled.push([new Float32Array(16)], ctx(16), null).warnings).toEqual([]);
    const stage = new DeEsserStage(settings, SR, 1);
    const high = new Float32Array(512);
    for (let i = 0; i < high.length; i += 1) {
      high[i] = 0.8 * Math.sin((2 * Math.PI * 8000 * i) / SR);
    }
    const emitted = stage.push([high], ctx(512), null);
    expect(emitted.warnings[0]).toContain("DE_ESSER_MAX_");
    expect(emitted.output[0]?.length).toBe(512);
    const sidechain = new DeEsserStage({ ...settings, mode: "sidechain" }, SR, 1);
    expect(sidechain.push([high], ctx(512), null).output[0]?.length).toBe(512);
  });

  it("瞬态关闭时直通；开启时输出长度一致并可按 scale 警告", () => {
    const settings = {
      enabled: true,
      attackDb: 2,
      sustainDb: -1,
      sensitivity: 0.5,
      fastSamples: 4,
      slowSamples: 40,
    };
    const disabled = new TransientStage({ ...settings, enabled: false }, 1, 1);
    expect(disabled.push([new Float32Array(8)], ctx(8), null).warnings).toEqual([]);
    const noop = new TransientStage({ ...settings, attackDb: 0, sustainDb: 0 }, 1, 1);
    expect(noop.push([new Float32Array(8)], ctx(8), null).warnings).toEqual([]);
    const stage = new TransientStage(settings, 1, 0.5);
    const input = [new Float32Array(128).fill(0.5)];
    const emitted = stage.push(input, ctx(128), null);
    expect(emitted.output[0]?.length).toBe(128);
    expect(emitted.warnings).toContain("TRANSIENT_PEAK_LIMITED");
  });

  it("饱和支持 1×/2×/4× 过采样并冲刷尾部", () => {
    for (const oversampling of [1, 2, 4] as const) {
      for (const type of ["tanh", "tube", "tape"] as const) {
        const stage = new SaturationStage({ enabled: true, type, driveDb: 6, mix: 1, oversampling }, 1, 0.5);
        const first = stage.push([new Float32Array(128).fill(0.3)], ctx(129), null);
        expect(first.output[0]?.length).toBe(127);
        expect(first.warnings).toContain("SATURATION_PEAK_LIMITED");
        const flushed = stage.flush(first.state, ctx(129));
        expect(flushed.output[0]?.length).toBe(1);
        expect(flushed.warnings).toContain("SATURATION_PEAK_LIMITED");
      }
    }
    const disabled = new SaturationStage({ enabled: false, type: "tanh", driveDb: 6, mix: 1, oversampling: 2 }, 1, 1);
    expect(disabled.push([new Float32Array(4)], ctx(4), null).warnings).toEqual([]);
    const dry = new SaturationStage({ enabled: true, type: "tanh", driveDb: 6, mix: 0, oversampling: 2 }, 1, 1);
    expect(dry.push([new Float32Array(4)], ctx(4), null).warnings).toEqual([]);
    const zeroMixFlush = new SaturationStage(
      { enabled: true, type: "tanh", driveDb: 6, mix: 1, oversampling: 2 },
      1,
      1,
    );
    expect(zeroMixFlush.flush(null, ctx(4)).output[0]?.length).toBe(0);
  });
});

describe("EqStage", () => {
  it("多块输出总长等于输入（含上下文裁剪）", () => {
    const fftSize = 2048 as const;
    const gain = new Float64Array(fftSize / 2 + 1).fill(1);
    const stage = new EqStage(gain, 1, fftSize);
    const total = 30000;
    let produced = 0;
    let state = null;
    for (let start = 0; start < total; start += 7000) {
      const length = Math.min(7000, total - start);
      const emitted = stage.push([new Float32Array(length).fill(0.25)], ctx(total), state);
      produced += emitted.output[0]?.length ?? 0;
      state = emitted.state;
    }
    produced += stage.flush(state, ctx(total)).output[0]?.length ?? 0;
    expect(produced).toBe(total);
  });

  it("renderBlock 返回完整时域段并处理镜像 bin", () => {
    const fftSize = 2048;
    const gain = new Float64Array(fftSize / 2 + 1).fill(0.5);
    const segment = [new Float32Array(4096).fill(0.1)];
    const rendered = renderBlock(segment, gain, fftSize);
    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.length).toBe(4096);
    expect(rendered[0]?.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("flush 一次确定两个块时按声道合并输出", () => {
    const fftSize = 2048 as const;
    const stride = (fftSize / 4) * 128;
    const context = fftSize * 2;
    // 余量小于 context：flush 会同时确定一个完整块与一个部分块。
    const total = stride * 3 + Math.max(1, context - 1000);
    const gain = new Float64Array(fftSize / 2 + 1).fill(1);
    const stage = new EqStage(gain, 2, fftSize);
    let produced = 0;
    let state = null;
    for (let start = 0; start < total; start += 50000) {
      const length = Math.min(50000, total - start);
      const emitted = stage.push(
        [new Float32Array(length).fill(0.1), new Float32Array(length).fill(-0.1)],
        ctx(total, 2),
        state,
      );
      produced += emitted.output[0]?.length ?? 0;
      state = emitted.state;
    }
    const flushed = stage.flush(state, ctx(total, 2));
    produced += flushed.output[0]?.length ?? 0;
    expect(produced).toBe(total);
  });
});
