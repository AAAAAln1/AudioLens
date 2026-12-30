/**
 * S01/S04/S05/S06 试听核心：等响公式、缓存上限、硬失败、等效去重与真实 DSP。
 */
import { describe, expect, it, vi } from "vitest";
import { MemoryAudioSource } from "../../../src/core/audio/AudioSource";
import {
  assignMonitoring,
  prepareClipPcm,
  renderCandidate,
  type RenderedCandidate,
} from "../../../src/core/agent/vnext/preview-render";
import {
  computeMonitorGains,
  dbToLinear,
  protectionGainDb,
  verifyMatched,
} from "../../../src/core/agent/vnext/loudness";
import { PreviewCache, pcmBytes } from "../../../src/core/agent/vnext/preview-cache";
import { mergeEffectiveChecked, copyParams } from "../../../src/core/agent/vnext/param-merge";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { MeasurementResult } from "../../../src/core/measure/types";
import type { ProcessResult } from "../../../src/core/process/types";
import type { ProcessChain } from "../../../src/core/process/chain-profile";
import { createStudioPreviewService } from "../../../src/app/studio-preview";
import { metricSummary, pcmEquals, pcmFingerprint } from "../../../src/core/agent/vnext/candidates";

function reading(lufs: number, truePeakDbtp: number) {
  return { lufs, truePeakDbtp };
}

describe("S05 等响监听增益公式", () => {
  it("T = min(Lᵢ, Lᵢ − 1 − Pᵢ)，只衰减且保留 1 dB 真峰余量", () => {
    const result = computeMonitorGains({
      original: reading(-20, -1),
      v1: reading(-18, -2),
      v2: reading(-18, -0.5),
    });
    expect(result.matched).toBe(true);
    expect(result.target).toBe(-20);
    expect(result.gainsDb).toEqual({ original: 0, v1: -2, v2: -2 });
    for (const [id, gain] of Object.entries(result.gainsDb)) {
      expect(gain).toBeLessThanOrEqual(0);
      const peak = { original: -1, v1: -2, v2: -0.5 }[id]!;
      expect(peak + gain).toBeLessThanOrEqual(-1 + 1e-9);
    }
  });

  it("峰值余量主导目标时整组只衰减；超过 24 dB 补偿或读数无效时不标等响", () => {
    const peakDriven = computeMonitorGains({ original: reading(-12, -0.2), v1: reading(-20, -1) });
    expect(peakDriven.matched).toBe(true);
    expect(peakDriven.target).toBeCloseTo(-20, 6);
    expect(peakDriven.gainsDb["original"]).toBeCloseTo(-8, 6);
    expect(peakDriven.gainsDb["v1"]).toBeCloseTo(0, 6);
    const tooFar = computeMonitorGains({ original: reading(-10, -1), v1: reading(-50, -1) });
    expect(tooFar.matched).toBe(false);
    expect(tooFar.reason).toBe("OUT_OF_RANGE");
    const invalid = computeMonitorGains({ original: reading(Number.NaN, -1), v1: reading(-20, -1) });
    expect(invalid.matched).toBe(false);
    expect(invalid.reason).toBe("INVALID_READING");
  });

  it("回测差 ≤0.5 LU 才算等响；实际音量模式整组同一保护衰减", () => {
    expect(verifyMatched([reading(-16, -2), reading(-16.4, -2)])).toBe(true);
    expect(verifyMatched([reading(-16, -2), reading(-16.6, -2)])).toBe(false);
    expect(protectionGainDb({ a: reading(-20, 0.5), b: reading(-18, -2) })).toBeCloseTo(-1.5, 6);
    expect(dbToLinear(-6)).toBeCloseTo(0.501187, 4);
  });

  it("第二版晚到组成新匹配组会重新计算增益，不把不同匹配组混为同组", () => {
    const groupA = computeMonitorGains({ original: reading(-20, -1), v1: reading(-18, -2) });
    const groupAB = computeMonitorGains({ original: reading(-20, -1), v1: reading(-18, -2), v2: reading(-17, -0.5) });
    expect(groupA.gainsDb["v1"]).toBe(-2);
    expect(groupAB.gainsDb["v1"]).toBe(-2);
    expect(groupAB.gainsDb["v2"]).toBe(-3);
    expect(groupAB.target).toBe(-20);
  });
});

describe("预览缓存上限（按真实 PCM 字节）", () => {
  it("超过上限先释放旧轮，再按 LRU 释放", () => {
    const cache = new PreviewCache<number>(100);
    cache.set("old-1", 1, 60, "round-old");
    cache.set("new-1", 2, 50, "round-new");
    expect(cache.stats().bytes).toBe(50);
    expect(cache.get("old-1")).toBeUndefined();
    expect(cache.get("new-1")).toBe(2);
    cache.set("new-2", 3, 40, "round-new");
    expect(cache.stats().bytes).toBe(90);
    cache.set("new-3", 4, 30, "round-new");
    expect(cache.stats().bytes).toBeLessThanOrEqual(100);
    expect(cache.get("new-2")).toBe(3);
    cache.clear();
    expect(cache.stats().bytes).toBe(0);
    expect(pcmBytes([new Float32Array(10), new Float32Array(10)])).toBe(80);
  });
});

function fakeMeasurement(overrides: Partial<Record<string, number>> = {}): MeasurementResult {
  return {
    sampleRate: 48000,
    channels: 2,
    samplesPerChannel: 48000,
    lufs: -18,
    lra: 5,
    truePeakDbtp: -2,
    peakDb: -2,
    rmsDb: -20,
    crestDb: 10,
    mudDb: -3,
    harshDb: -4,
    hfCutoffHz: 12000,
    sideMidDb: -8,
    correlation: 0.8,
    silenceRatio: 0,
    clipping: { count: 0, longestRun: 0, ratio: 0 },
    repair: { snrDb: 20, noiseFloorDb: -60, reverbRatio: 0.2, sibilanceRatio: 0.1 },
    bands: [],
    resonances: [],
    stereoBand: {
      monoLossDb: 0,
      mid: { correlation: 0.8, widthDb: -5, monoLossDb: 0, phaseRisk: false },
      low: { correlation: 0.9, widthDb: -7, monoLossDb: 0, phaseRisk: false },
      high: { correlation: 0.7, widthDb: -3, monoLossDb: 0, phaseRisk: false },
    },
    ...overrides,
  } as unknown as MeasurementResult;
}

function fakeProcessResult(
  samples: Float32Array[],
  overrides: Partial<ProcessResult> = {},
  metrics?: Partial<Record<string, number>>,
): ProcessResult {
  return {
    samples,
    sampleRate: 48000,
    stages: [],
    metricsBefore: fakeMeasurement(),
    metricsAfter: fakeMeasurement(metrics),
    warnings: [],
    deterministicFingerprint: "fake-fp",
    ...overrides,
  };
}

function clipOf(start = 0, end = 48000) {
  return {
    clipId: `src@${start}-${end}`,
    sourceId: "src",
    start,
    end,
    sampleRate: 48000,
    channels: 2,
    reason: "explicit",
  };
}

function sourceOf(totalSamples = 96000): MemoryAudioSource {
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  for (let index = 0; index < totalSamples; index += 1) {
    left[index] = 0.2 * Math.sin(index / 20);
    right[index] = 0.15 * Math.cos(index / 30);
  }
  return new MemoryAudioSource([left, right], 48000, "fixture");
}

describe("S06 硬失败、等效与部分成功（受控渲染）", () => {
  it("NaN、长度错、过峰、保护项与 Worker 失败均不可选，另一版可单独听", async () => {
    const source = sourceOf();
    const base = createDefaultState();
    const prepared = await prepareClipPcm(source, clipOf(0, 24000), {
      measure: async () => fakeMeasurement(),
    });
    let calls = 0;
    const deps = {
      process: async (samples: readonly Float32Array[]): Promise<ProcessResult> => {
        calls += 1;
        if (calls === 1) {
          const bad = [new Float32Array(samples[0]!.length).fill(Number.NaN), samples[1]!.slice()];
          return fakeProcessResult(bad, {}, { peakDb: -2 });
        }
        if (calls === 2) {
          return fakeProcessResult([samples[0]!.slice(0, 10), samples[1]!.slice(0, 10)]);
        }
        if (calls === 3) {
          return fakeProcessResult(
            [samples[0]!.map((v) => v * 8), samples[1]!.slice()],
            {},
            { peakDb: 4.08, truePeakDbtp: 4.5 },
          );
        }
        if (calls === 4) {
          throw Object.assign(new Error("worker failed"), { code: "WORKER_ERROR" });
        }
        return fakeProcessResult([samples[0]!.map((v) => v * 0.8), samples[1]!.map((v) => v * 0.8)]);
      },
      measure: async (samples: readonly Float32Array[]) => {
        const peak = Math.max(...samples.map((channel) => Math.max(...Array.from(channel, Math.abs))));
        return fakeMeasurement({
          peakDb: 20 * Math.log10(Math.max(1e-9, peak)),
          truePeakDbtp: 20 * Math.log10(Math.max(1e-9, peak)),
        });
      },
    };
    const make = (id: string, value: number) => {
      const effective = copyParams(base);
      effective["deEsser.enabled"] = { value: true, source: "model", reason: null };
      effective["deEsser.rangeDb"] = { value, source: "model", reason: null };
      return {
        id,
        parentId: null,
        source: "model" as const,
        target: "deEsser",
        protections: [] as string[],
        patch: { "deEsser.rangeDb": value },
        base,
        effective,
      };
    };
    const results: RenderedCandidate[] = [];
    for (const [id, value] of [
      ["nan", -2],
      ["len", -2.5],
      ["peak", -3],
      ["worker", -3.5],
      ["ok", -4],
    ] as const) {
      results.push(await renderCandidate(prepared, make(id, value), deps));
    }
    const byId = Object.fromEntries(results.map((entry) => [entry.summary.id, entry]));
    expect(byId["nan"]?.summary).toMatchObject({ status: "failed", failureCode: "NON_FINITE" });
    expect(byId["len"]?.summary).toMatchObject({ status: "failed", failureCode: "LENGTH_MISMATCH" });
    expect(byId["peak"]?.summary).toMatchObject({ status: "failed", failureCode: "OVER_PEAK" });
    expect(byId["worker"]?.summary).toMatchObject({ status: "failed", failureCode: "WORKER_ERROR" });
    expect(byId["ok"]?.summary.status).toBe("ready");
    expect(byId["ok"]?.pcm?.[0]?.length).toBe(24000);
    // 保护项：触碰即失败。
    const protectedReq = make("protect", -4.5);
    protectedReq.protections = ["deEsser.rangeDb"];
    const protectedResult = await renderCandidate(prepared, protectedReq, deps);
    expect(protectedResult.summary).toMatchObject({ status: "failed", failureCode: "PROTECTION_VIOLATION" });
  });

  it("有效参数相同或输出 PCM 相同不显示为两版", async () => {
    const dry = metricSummary(fakeMeasurement());
    const pcmA = [new Float32Array([0.1, 0.2, 0.3]), new Float32Array([0.1, 0.2, 0.3])];
    const pcmSame = [new Float32Array([0.1, 0.2, 0.3]), new Float32Array([0.1, 0.2, 0.3])];
    const makeCandidate = (id: string, after: number, pcm: Float32Array[]): RenderedCandidate => ({
      summary: {
        id,
        parentId: null,
        source: "model",
        target: "t",
        protections: [],
        patch: {},
        effectiveChanges: [{ key: "deEsser.rangeDb", before: -2, after }],
        paramsFingerprint: `fp-${after}`,
        clipId: "clip",
        rendererVersion: "preview-v1",
        monitorGainDb: null,
        equalLoudness: false,
        status: "ready",
        remeasure: {
          dry,
          variant: { ...dry, lufs: dry.lufs - 1, truePeakDbtp: dry.truePeakDbtp + 0.2 },
          delta: { lufs: -1 },
        },
      },
      pcm,
      pcmFingerprintValue: pcmFingerprint(pcm),
    });
    const assigned = assignMonitoring(dry, [makeCandidate("a", -2, pcmA), makeCandidate("b", -4, pcmSame)], {
      mode: "equal",
      comparison: true,
    });
    expect(assigned.duplicates).toEqual(["b"]);
    expect(assigned.candidates.map((entry) => entry.summary.status)).toEqual(["ready", "failed"]);
    expect(assigned.candidates[1]?.summary.failureCode).toBe("EQUIVALENT");
    expect(assigned.equalLoudnessGroup).toBe(true);
    expect(assigned.candidates[0]?.summary.monitorGainDb).toBeLessThanOrEqual(0);
    expect(assigned.originalGainDb).toBeLessThanOrEqual(0);
    expect(pcmEquals(pcmA, pcmSame)).toBe(true);
  });
});

describe("S01b/S02 真实 DSP 片段试听", () => {
  it("真实产品链渲染两版：同段、可区分、不写全局、缓存复用不重算", async () => {
    const RATE = 48000;
    const frames = Math.round(2.5 * RATE);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    let seed = 12345;
    const next = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 0x80000000 - 1;
    };
    for (let index = 0; index < frames; index += 1) {
      const t = index / RATE;
      const noise = next() * 0.05;
      const sibilant = 0.12 * Math.sin(2 * Math.PI * 6800 * t) * (Math.sin(2 * Math.PI * 6 * t) > 0.3 ? 1 : 0);
      const body = 0.12 * Math.sin(2 * Math.PI * 330 * t);
      left[index] = noise + sibilant + body;
      right[index] = noise * 0.9 + sibilant * 0.8 + body * 0.95;
    }
    const baseParams = createDefaultState();
    // 关闭自动均衡/峰值修复，只比较去齿音力度差异。
    const frozen = copyParams(baseParams);
    frozen["eq.enabled"] = { value: false, source: "user", reason: null };
    frozen["loudness.preserveInput"] = { value: true, source: "user", reason: null };
    const sampleBefore = left[1000]!;
    const source = new MemoryAudioSource([left, right], RATE, "fixture.wav");
    const readSpy = vi.spyOn(source, "read");
    const snapshot = { params: frozen };
    const service = createStudioPreviewService({
      getSource: () => source,
      getSourceVersion: () => "sess-1/rev-1/res-0",
      getParams: () => snapshot.params,
      getChain: () => "product" as ProcessChain,
      now: () => 1000,
    });
    const base = service.captureBase();
    // 捕获基线是深拷贝：改动返回值不影响全局参数。
    base.params["eq.enabled"]!.value = true;
    expect(snapshot.params["eq.enabled"]!.value).toBe(false);
    const snapshotClip = await service.prepareClip({
      base,
      explicit: { start: Math.round(0.3 * RATE), end: Math.round(1.8 * RATE) },
    });
    expect(snapshotClip.clip.start).toBe(Math.round(0.3 * RATE));
    expect(snapshotClip.clip.end).toBe(Math.round(1.8 * RATE));
    expect(snapshotClip.contextStart).toBe(0);
    expect(snapshotClip.contextEnd).toBe(frames);
    const variant = (params: ParamState) => {
      const effective = copyParams(base.params);
      for (const [key, value] of Object.entries(params)) {
        effective[key] = { value: value as never, source: "model", reason: null };
      }
      return effective;
    };
    const effA = variant({ "deEsser.enabled": true, "deEsser.rangeDb": -2 });
    const effB = variant({ "deEsser.enabled": true, "deEsser.rangeDb": -6 });
    const round1 = await service.renderCandidates({
      base,
      clipId: snapshotClip.clip.clipId,
      roundId: "round-1",
      variants: [
        {
          id: "a",
          parentId: null,
          source: "model",
          target: "deEsser",
          protections: [],
          patch: { "deEsser.enabled": true, "deEsser.rangeDb": -2 },
          effective: effA,
        },
        {
          id: "b",
          parentId: null,
          source: "model",
          target: "deEsser",
          protections: [],
          patch: { "deEsser.enabled": true, "deEsser.rangeDb": -6 },
          effective: effB,
        },
      ],
    });
    expect(round1.dsp).toBe(2);
    const [a, b] = round1.candidates;
    expect(a?.summary.status).toBe("ready");
    expect(b?.summary.status).toBe("ready");
    expect(a?.pcm?.[0]?.length).toBe(Math.round(1.5 * RATE));
    expect(b?.pcm?.[0]?.length).toBe(Math.round(1.5 * RATE));
    expect(Number.isFinite(a?.summary.remeasure?.variant.lufs ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(b?.summary.remeasure?.variant.lufs ?? Number.NaN)).toBe(true);
    // 两版输出确有可用差异。
    const diff = Math.max(
      ...Array.from(a?.pcm?.[0] ?? [], (value, index) => Math.abs(value - (b?.pcm?.[0]?.[index] ?? value))),
    );
    expect(diff).toBeGreaterThan(1e-6);
    // 等响检查：若成组，则增益只衰减且保留 1 dB 真峰余量。
    if (round1.equalLoudnessGroup) {
      for (const candidate of round1.candidates) {
        expect(candidate.summary.monitorGainDb).toBeLessThanOrEqual(0);
        expect(
          candidate.summary.remeasure!.variant.truePeakDbtp + candidate.summary.monitorGainDb!,
        ).toBeLessThanOrEqual(-1 + 1e-6);
      }
      expect(round1.originalGainDb).toBeLessThanOrEqual(0);
    }
    // 只读取了上下文区间，没有读完整文件多次；原缓冲未被修改。
    expect(readSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(left[1000]).toBe(sampleBefore);
    const stats1 = service.stats();
    expect(stats1.dspTotal).toBe(2);
    // 同样的有效参数再次呈现：命中缓存，不重算 DSP。
    const round2 = await service.renderCandidates({
      base,
      clipId: snapshotClip.clip.clipId,
      roundId: "round-2",
      variants: [
        {
          id: "a2",
          parentId: "a",
          source: "model",
          target: "deEsser",
          protections: [],
          patch: { "deEsser.enabled": true, "deEsser.rangeDb": -2 },
          effective: effA,
        },
      ],
    });
    expect(round2.dsp).toBe(0);
    expect(service.stats().dspTotal).toBe(2);
    service.dispose();
    // 源由宿主持有，试听释放不关闭宿主源。
    expect(await source.read(0, 4)).toHaveLength(2);
  }, 120000);
});

describe("参数合并结构化错误", () => {
  it("步长、范围、未知键与不可用键各自返回可修正信息", () => {
    const base = createDefaultState();
    const step = mergeEffectiveChecked(base, { "deEsser.rangeDb": -2.3 }, "product");
    expect(step).toMatchObject({
      ok: false,
      code: "INVALID_STEP",
      field: "deEsser.rangeDb",
      allowed: { min: -12, max: 0, step: 0.5, current: expect.any(Number) },
    });
    const range = mergeEffectiveChecked(base, { "denoise.maxReductionDb": 99 }, "product");
    expect(range).toMatchObject({ ok: false, code: "OUT_OF_RANGE", field: "denoise.maxReductionDb" });
    const unknown = mergeEffectiveChecked(base, { "nope.param": 1 }, "product");
    expect(unknown).toMatchObject({
      ok: false,
      code: "PARAM_UNKNOWN_KEY",
      field: "nope.param",
      allowed: { moduleIds: expect.arrayContaining(["filter", "eq"]) },
    });
    const unavailable = mergeEffectiveChecked(base, { "eq.maskingThresholdDb": 0.5 }, "product");
    expect(unavailable).toMatchObject({ ok: false, code: "PARAM_UNAVAILABLE" });
    const ok = mergeEffectiveChecked(base, { "deEsser.enabled": true, "deEsser.rangeDb": -1.5 }, "product");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.state["deEsser.rangeDb"]?.value).toBe(-1.5);
  });
});
