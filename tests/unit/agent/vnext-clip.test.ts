/**
 * S02/S03/S04 选窗与探测：坐标、上下文、短片段、短文件、无效位置与有限探测。
 */
import { describe, expect, it } from "vitest";
import { createStudioPreviewService } from "../../../src/app/studio-preview";
import { MemoryAudioSource } from "../../../src/core/audio/AudioSource";
import { createDefaultState } from "../../../src/core/params/defaults";
import {
  contextRange,
  probeClip,
  readExact,
  selectClip,
  trimContext,
  type ReadSamples,
} from "../../../src/core/agent/vnext/clip";

const RATE = 48000;

function base(overrides: Partial<Parameters<typeof selectClip>[0]> = {}) {
  return {
    totalSamples: 70 * RATE,
    sampleRate: RATE,
    channels: 2,
    sourceId: "src-1",
    ...overrides,
  };
}

describe("S02 片段坐标与上下文", () => {
  it("显式 42–54 秒：每声道整数样本 [2016000,2592000)，长度 576000", () => {
    const result = selectClip(base({ explicit: { start: 42 * RATE, end: 54 * RATE } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clip.start).toBe(2016000);
    expect(result.clip.end).toBe(2592000);
    expect(result.clip.end - result.clip.start).toBe(576000);
    expect(result.comparison).toBe(true);
    const context = contextRange(result.clip, 70 * RATE);
    expect(context).toEqual({ start: 1920000, end: 2688000 });
  });

  it("超过 20 秒取区间中部 12 秒并注明实际范围", () => {
    const result = selectClip(base({ explicit: { start: 10 * RATE, end: 40 * RATE } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clip.start).toBe(19 * RATE);
    expect(result.clip.end).toBe(31 * RATE);
    expect(result.notes.join(" ")).toContain("取区间中部 12 秒");
  });

  it("波形框选超过 20 秒时保留用户完整区间", () => {
    const result = selectClip(base({ selection: { startSample: 10 * RATE, endSample: Math.round(45.6 * RATE) } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clip.start).toBe(10 * RATE);
    expect(result.clip.end).toBe(Math.round(45.6 * RATE));
    expect(result.clip.reason).toBe("workbench_selection");
  });

  it("显式无效位置提示重选，绝不回退片头", () => {
    for (const explicit of [
      { start: -1, end: 480000 },
      { start: 480000, end: 100 },
      { start: 0, end: 70 * RATE + 1 },
      { start: 10.5, end: 20 * RATE },
    ]) {
      const result = selectClip(base({ explicit }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("CLIP_INVALID_SELECTION");
    }
  });

  it("显式短选区保持原长度；卡内 4–20 秒可调并自动夹取", () => {
    const short = selectClip(base({ explicit: { start: RATE, end: Math.round(2.5 * RATE) } }));
    expect(short.ok).toBe(true);
    if (short.ok) expect(short.clip.end - short.clip.start).toBe(Math.round(1.5 * RATE));
    const clampedMin = selectClip(base({ probeCenter: 20 * RATE, targetSeconds: 1 }));
    expect(clampedMin.ok).toBe(true);
    if (clampedMin.ok) expect(clampedMin.clip.end - clampedMin.clip.start).toBe(4 * RATE);
    const clampedMax = selectClip(base({ probeCenter: 30 * RATE, targetSeconds: 99 }));
    expect(clampedMax.ok).toBe(true);
    if (clampedMax.ok) expect(clampedMax.clip.end - clampedMax.clip.start).toBe(20 * RATE);
    const custom = selectClip(base({ probeCenter: 30 * RATE, targetSeconds: 8 }));
    expect(custom.ok).toBe(true);
    if (custom.ok) expect(custom.clip.end - custom.clip.start).toBe(8 * RATE);
  });

  it("靠近边缘整体平移；短文件使用可用长度；不足 400 ms 不作等响比较", () => {
    const head = selectClip(base({ playhead: 0 }));
    expect(head.ok).toBe(true);
    if (head.ok) expect([head.clip.start, head.clip.end]).toEqual([0, 12 * RATE]);
    const tail = selectClip(base({ playhead: 70 * RATE }));
    expect(tail.ok).toBe(true);
    if (tail.ok) expect([tail.clip.start, tail.clip.end]).toEqual([58 * RATE, 70 * RATE]);
    const shortFile = selectClip(base({ totalSamples: Math.round(7.5 * RATE), probeCenter: 1000 }));
    expect(shortFile.ok).toBe(true);
    if (shortFile.ok) {
      expect(shortFile.clip.end - shortFile.clip.start).toBe(Math.round(7.5 * RATE));
      expect(shortFile.notes.join(" ")).toContain("文件较短");
    }
    const tiny = selectClip(base({ explicit: { start: 0, end: Math.round(0.3 * RATE) } }));
    expect(tiny.ok).toBe(true);
    if (tiny.ok) {
      expect(tiny.comparison).toBe(false);
      expect(tiny.notes.join(" ")).toContain("400 ms");
    }
    const twoSeconds = selectClip(base({ explicit: { start: 0, end: 2 * RATE } }));
    expect(twoSeconds.ok).toBe(true);
    if (twoSeconds.ok) {
      expect(twoSeconds.comparison).toBe(true);
      expect(twoSeconds.notes.join(" ")).toContain("短片段，结果仅供参考");
    }
  });

  it("无效工作台选区被忽略，继续使用播放头；无任何线索要求定位", () => {
    const result = selectClip(base({ selection: { startSample: 100, endSample: 50 }, playhead: 30 * RATE }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.clip.reason).toBe("playhead");
    const none = selectClip(base({}));
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.code).toBe("CLIP_NEEDS_LOCATION");
  });

  it("波形单击零长度选区按定位中心取窗，越界选区走自动探测而非 CLIP_NEEDS_LOCATION", async () => {
    const pcm = new Float32Array(RATE * 60).map((_, i) => 0.2 * Math.sin((2 * Math.PI * 120 * i) / RATE));
    const source = new MemoryAudioSource([pcm, pcm.slice()], RATE, "fixture.wav");
    for (const selection of [
      { startSample: 20 * RATE, endSample: 20 * RATE },
      { startSample: 70 * RATE, endSample: 80 * RATE },
    ]) {
      const service = createStudioPreviewService({
        getSource: () => source,
        getSourceVersion: () => "src",
        getParams: createDefaultState,
        getChain: () => "product",
        getSelection: () => selection,
      });
      const clip = await service.prepareClip();
      expect(clip.clip.end).toBeGreaterThan(clip.clip.start);
      expect(clip.clip.reason).not.toBe("explicit");
      service.dispose();
    }
  });

  it("裁切保持同一坐标且不修改原缓冲", () => {
    const context = [
      new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
      new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
    ];
    const trimmed = trimContext(context, 2, { start: 4, end: 8 });
    expect(Array.from(trimmed[0]!)).toEqual([2, 3, 4, 5]);
    expect(Array.from(context[0]!)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe("S03 流式源探测与短读补齐", () => {
  it("长文件在 90 秒起试听：5 个均匀候选各读不超过 1 秒，选出有声窗口", async () => {
    const reads: { start: number; count: number }[] = [];
    const read: ReadSamples = async (start, count) => {
      reads.push({ start, count });
      const length = Math.min(count, 48000);
      const left = new Float32Array(length);
      for (let index = 0; index < length; index += 1) {
        const seconds = (start + index) / RATE;
        left[index] = seconds >= 88 && seconds <= 100 ? 0.25 * Math.sin(2 * Math.PI * 440 * seconds) : 0;
      }
      return [left, left.slice()];
    };
    const result = await probeClip(read, { totalSamples: 130 * RATE, sampleRate: RATE, channels: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(reads).toHaveLength(5);
    expect(reads.every((entry) => entry.count <= RATE)).toBe(true);
    expect(reads.reduce((sum, entry) => sum + entry.count, 0)).toBeLessThanOrEqual(5 * RATE);
    expect(result.probe.center).toBeGreaterThanOrEqual(88 * RATE);
    expect(result.probe.center).toBeLessThanOrEqual(100 * RATE);
    const selected = selectClip(base({ totalSamples: 130 * RATE, probeCenter: result.probe.center }));
    expect(selected.ok).toBe(true);
    if (selected.ok) {
      expect(selected.clip.start).toBeLessThan(100 * RATE);
      expect(selected.clip.end).toBeGreaterThan(88 * RATE);
    }
  });

  it("全静音或非有限探测返回需手动定位，不生成虚假代表段", async () => {
    const silent: ReadSamples = async (_start, count) => [
      new Float32Array(Math.min(count, RATE)),
      new Float32Array(Math.min(count, RATE)),
    ];
    const result = await probeClip(silent, { totalSamples: 60 * RATE, sampleRate: RATE, channels: 2 });
    expect(result).toEqual({ ok: false, code: "CLIP_NO_SIGNAL", message: expect.stringContaining("手动") });
    const broken: ReadSamples = async (_start, count) => [new Float32Array(Math.min(count, RATE)).fill(Number.NaN)];
    const failed = await probeClip(broken, { totalSamples: 60 * RATE, sampleRate: RATE, channels: 1 });
    expect(failed.ok).toBe(false);
  });

  it("readExact 循环补齐短读；EOF 明确返回", async () => {
    const calls: number[] = [];
    const short: ReadSamples = async (start, count) => {
      calls.push(count);
      const length = Math.min(count, 4);
      return [new Float32Array(length).fill(start), new Float32Array(length).fill(start)];
    };
    const result = await readExact(short, 0, 10);
    expect(result.eof).toBe(false);
    expect(result.samples[0]!.length).toBe(10);
    expect(Array.from(result.samples[0]!)).toEqual([0, 0, 0, 0, 4, 4, 4, 4, 8, 8]);
    expect(calls).toEqual([10, 6, 2]);
    const eof: ReadSamples = async () => [new Float32Array(0)];
    expect((await readExact(eof, 0, 10)).eof).toBe(true);
  });
});
