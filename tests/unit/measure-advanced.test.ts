import { describe, expect, it } from "vitest";
import { measure } from "../../src/core/measure/index";
import { measureRepairDiagnostics } from "../../src/core/measure/repair-diagnostics";
import { measureSections } from "../../src/core/measure/sections";
import { measureStereoBand } from "../../src/core/measure/stereo-band";

/**
 * 生成带事件的正弦。
 *
 * @param sampleRate 采样率
 * @param seconds 时长
 * @returns 信号
 */
function signalWithEvents(sampleRate: number, seconds: number): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] =
      0.2 * Math.sin((2 * Math.PI * 440 * i) / sampleRate) + 0.2 * Math.sin((2 * Math.PI * 50 * i) / sampleRate);
  }
  output[1000] = 0.95;
  for (let i = 20000; i < 20064; i += 1) {
    output[i] = 0;
  }
  return output;
}

describe("修复诊断测量", () => {
  it("哼声、爆音与掉音可被检测，字段有限", () => {
    const input = signalWithEvents(48000, 1);
    const repair = measureRepairDiagnostics([input], 48000);
    expect(repair.hum50Db).toBeGreaterThan(12);
    expect(repair.clicks.count).toBeGreaterThanOrEqual(1);
    expect(repair.dropouts.count).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(repair.noiseFloorDb)).toBe(true);
    expect(Number.isFinite(repair.snrDb)).toBe(true);
    expect(repair.sibilanceRatio).toBeGreaterThanOrEqual(0);
    expect(repair.plosiveCount).toBeGreaterThanOrEqual(0);
  });

  it("静音输入返回哨兵值", () => {
    const repair = measureRepairDiagnostics([new Float32Array(4800)], 48000);
    expect(repair.noiseFloorDb).toBe(-120);
    expect(repair.clicks.count).toBe(0);
    expect(repair.dropouts.count).toBe(0);
    expect(repair.hum50Db).toBe(0);
  });
});

describe("三段立体声测量", () => {
  it("相同双声道相关度为 1 且折叠损失为 0", () => {
    const length = 4800;
    const left = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      left[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    const result = measureStereoBand([left, left.slice()], 48000);
    expect(result.low.correlation).toBeCloseTo(1, 5);
    expect(result.mid.correlation).toBeCloseTo(1, 5);
    expect(result.high.correlation).toBeCloseTo(1, 5);
    expect(result.monoLossDb).toBeCloseTo(0, 5);
    expect(result.low.phaseRisk).toBe(false);
  });

  it("单声道输入返回中性值", () => {
    const result = measureStereoBand([new Float32Array(4800).fill(0.1)], 48000);
    expect(result.low.correlation).toBe(1);
    expect(result.monoLossDb).toBe(0);
  });
});

describe("分段结构", () => {
  it("段落连续覆盖且标签合法", () => {
    const sampleRate = 48000;
    const length = sampleRate * 2;
    const output = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      const amplitude = i < length / 2 ? 0.1 : 0.4;
      output[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
    }
    const sections = measureSections([output], sampleRate, {
      blockSamples: 24000,
      clusterCount: 2,
      minSectionBlocks: 1,
    });
    expect(sections.length).toBeGreaterThanOrEqual(1);
    expect(sections[0]?.startSample).toBe(0);
    expect(sections[sections.length - 1]?.endSample).toBe(length);
    for (const section of sections) {
      expect(["quiet", "verse", "chorus", "speech", "instrumental"]).toContain(section.label);
      expect(section.confidence).toBeGreaterThanOrEqual(0);
      expect(section.confidence).toBeLessThanOrEqual(1);
      expect(section.endSample).toBeGreaterThan(section.startSample);
    }
  });

  it("空输入返回空列表", () => {
    expect(measureSections([new Float32Array(0)], 48000)).toEqual([]);
  });

  it("短段合并后保持连续覆盖", () => {
    const sampleRate = 48000;
    const blockSamples = 2400;
    const length = blockSamples * 8;
    const output = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      const block = Math.floor(i / blockSamples);
      const amplitude = block % 2 === 0 ? 0.05 : 0.4;
      output[i] = amplitude * Math.sin((2 * Math.PI * (block % 2 === 0 ? 200 : 4000) * i) / sampleRate);
    }
    const sections = measureSections([output], sampleRate, {
      blockSamples,
      clusterCount: 3,
      minSectionBlocks: 2,
    });
    expect(sections.length).toBeGreaterThanOrEqual(1);
    for (let index = 0; index < sections.length; index += 1) {
      const section = sections[index];
      if (!section) {
        continue;
      }
      expect((section.endSample - section.startSample) / blockSamples).toBeGreaterThanOrEqual(2);
      const next = sections[index + 1];
      if (next) {
        expect(next.startSample).toBe(section.endSample);
      }
    }
  });

  it("块数少于聚类数时仍返回合法段", () => {
    const output = new Float32Array(4800);
    for (let i = 0; i < output.length; i += 1) {
      output[i] = 0.2 * Math.sin((2 * Math.PI * 500 * i) / 48000);
    }
    const sections = measureSections([output], 48000, {
      blockSamples: 480000,
      clusterCount: 6,
      minSectionBlocks: 1,
    });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.label).toBe("chorus");
  });
});

describe("measure 聚合扩展字段", () => {
  it("repair 与 stereoBand 字段存在且有限", () => {
    const input = signalWithEvents(48000, 0.5);
    const result = measure([input, input.slice()], 48000);
    expect(Number.isFinite(result.repair.noiseFloorDb)).toBe(true);
    expect(Number.isFinite(result.repair.snrDb)).toBe(true);
    expect(Number.isFinite(result.stereoBand.low.correlation)).toBe(true);
    expect(Number.isFinite(result.stereoBand.monoLossDb)).toBe(true);
    expect(JSON.stringify(result).includes("NaN")).toBe(false);
  });
});
