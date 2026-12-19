import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeWav } from "../../src/core/audio/wav";
import { buildWavExport } from "../../src/core/export/wav";
import { measure } from "../../src/core/measure";
import { buildPresetState, getBuiltInPreset } from "../../src/core/params/builtin-presets";
import { createDefaultState, setValue } from "../../src/core/params/store";
import { loudnessGoal } from "../../src/core/process/loudness-policy";
import { processProduct } from "../../src/core/process/product-chain";
import { buildVerifyReport } from "../../src/core/verify/metrics-diff";

const fixture = (name: string) => decodeWav(readFileSync(`tests/fixtures/input/${name}.wav`));

describe("默认增强的输入响度下限", () => {
  it("大动态、微小正余量和超出旋钮范围的输入不会被固定目标衰减", () => {
    const params = createDefaultState();
    const levels = { tp: -1.01, lra: 27, lufs: -7.9 };
    expect(loudnessGoal(params, -7.9, levels, null)?.target).toBe(-7.9);
    expect(loudnessGoal(params, -7.9, levels, -22)?.target).toBe(-22);
    expect(loudnessGoal(params, -7.9, null, null)).toBeNull();
    expect(loudnessGoal(params, -120, levels, null)).toBeNull();
    expect(loudnessGoal(params, -10, { ...levels, lufs: -Infinity }, null)).toBeNull();
  });

  it.each([
    ["hot-sine", "default"],
    ["interview", "interview"],
    ["interview", "strong-repair"],
    ["classroom", "classroom"],
    ["voice", "vocal-clarity"],
  ])("%s 输出及 WAV 回读均保持响度并守住峰值", async (name, id) => {
    const audio = fixture(name);
    const params = id === "default" ? createDefaultState() : buildPresetState(getBuiltInPreset(id)!, "standard").state;
    const result = await processProduct(audio.samples, audio.sampleRate, params);
    const wav = decodeWav(buildWavExport(result, params, null).bytes);
    const decoded = measure(wav.samples, wav.sampleRate);
    // 导出会复制单声道到左右声道，以相同声道布局的原声作为基准。
    const source = audio.samples.length === 1 ? [audio.samples[0]!, audio.samples[0]!] : audio.samples;
    const stereoBefore = measure(source, audio.sampleRate);
    expect(decoded.lufs - stereoBefore.lufs).toBeCloseTo(result.metricsAfter.lufs - result.metricsBefore.lufs, 3);
    for (const [before, metrics] of [
      [result.metricsBefore, result.metricsAfter],
      [stereoBefore, decoded],
    ] as const) {
      expect(metrics.lufs).toBeGreaterThanOrEqual(before.lufs - 0.05);
      expect(metrics.lufs).toBeLessThanOrEqual(before.lufs + 3.01);
      expect(metrics.truePeakDbtp).toBeLessThanOrEqual(Number(params["loudness.targetTruePeakDbtp"]!.value) + 0.001);
      expect(metrics.clipping.count).toBe(0);
    }
  });

  it("明确指定默认值也按固定响度执行，报告区分保护与定值", async () => {
    const { samples, sampleRate } = fixture("interview");
    const params = setValue(createDefaultState(), "loudness.targetLufs", -16);
    const { metricsBefore: before, metricsAfter: after } = await processProduct(samples, sampleRate, params);
    expect(after.lufs).toBeCloseTo(-16, 1);
    const options = { targetLufs: -16, targetTruePeakDbtp: -1 };
    expect(buildVerifyReport(before, after, options).metrics[0]?.status).toBe("pass");
    const preserve = { ...options, loudnessMode: "preserve" as const };
    expect(buildVerifyReport(before, after, preserve).metrics[0]?.status).toBe("fail");
    expect(buildVerifyReport(after, before, preserve).metrics[0]?.status).toBe("pass");
  });

  it("关闭软削波时，短促过峰只触发局部限幅，非规则流式输出逐样本一致", async () => {
    const rate = 44100;
    const left = Float32Array.from({ length: rate + 177 }, (_, i) => Math.sin(i / 5) * 0.48);
    const right = left.map((v) => v * 0.64);
    for (const index of [0, 1708, 21871, left.length - 1]) left[index] = 0.999;
    const audio = [left, right];
    const params = buildPresetState(getBuiltInPreset("edm-impact")!, "standard").state;
    const whole = await processProduct(audio, rate, params);
    const output = audio.map((channel) => new Float32Array(channel.length));
    let length = 0;
    const stream = await processProduct(audio, rate, params, {
      chunkSamples: 1709,
      onOutput: (chunk) => {
        chunk.forEach((channel, c) => output[c]!.set(channel, length));
        length += chunk[0]!.length;
      },
    });
    expect(length).toBe(left.length);
    expect(whole.metricsAfter.truePeakDbtp).toBeLessThanOrEqual(-2);
    expect(whole.metricsAfter.lufs).toBeGreaterThanOrEqual(whole.metricsBefore.lufs - 0.05);
    expect(stream.metricsAfter.lufs).toBeCloseTo(whole.metricsAfter.lufs, 5);
    output.forEach((channel, c) => expect(channel.every((v, i) => v === whole.samples[c]![i])).toBe(true));
  });

  it("持续满幅信号无法同时满足严格峰值时保留告警", async () => {
    const input = [Float32Array.from({ length: 48000 }, (_, i) => Math.sin((i * Math.PI) / 24) * 0.99)];
    const params = setValue(createDefaultState(), "loudness.targetTruePeakDbtp", -6);
    const result = await processProduct(input, 48000, params);
    expect(result.metricsAfter.truePeakDbtp).toBeLessThanOrEqual(-6);
    expect(result.warnings).toContain("LOUDNESS_TARGET_NOT_REACHED");
  });
});
