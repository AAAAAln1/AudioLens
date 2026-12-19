import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeWav } from "../../src/core/audio/wav";
import { buildWavExport } from "../../src/core/export/wav";
import { measure } from "../../src/core/measure/index";
import {
  BUILT_IN_PRESETS,
  buildPresetState,
  getBuiltInPreset,
  PRESET_INTENSITIES,
} from "../../src/core/params/builtin-presets";
import { createDefaultState } from "../../src/core/params/defaults";
import { deserializePreset, serializePreset, toPreset } from "../../src/core/params/preset";
import { processProduct } from "../../src/core/process/product-chain";
import { basePlan } from "../../src/core/process/product-plan-base";
import { StereoWidthStage } from "../../src/core/process/chunk-stages/stereo-stage";

function settings(id: string) {
  return buildPresetState(getBuiltInPreset(id)!, "standard").state;
}

function signal(rate: number, length: number, side = 1): Float32Array {
  return Float32Array.from({ length }, (_, i) => {
    const phase = (2 * Math.PI * i) / rate;
    return 0.23 * Math.sin(50 * phase) + 0.08 * Math.sin(900 * phase) + side * 0.038 * Math.sin(3200 * phase);
  });
}

describe("内置预设渲染与导入", () => {
  it("预览模式下切换场景清除前一处理链，保持导出选项和原状态", () => {
    const base = createDefaultState();
    base["global.processingMode"] = { source: "user", value: "preview", reason: null };
    base["output.bitDepth"] = { source: "user", value: "16", reason: null };
    const previous = buildPresetState(getBuiltInPreset("strong-repair")!, "strong", base).state;
    for (const preset of BUILT_IN_PRESETS) {
      const unique = new Set<string>();
      for (const { id } of PRESET_INTENSITIES) {
        const { state, warnings } = buildPresetState(preset, id, previous);
        expect(warnings).toEqual([]);
        expect(state).toEqual(buildPresetState(preset, id, base).state);
        expect(state["output.bitDepth"]).toEqual(base["output.bitDepth"]);
        expect(state["global.processingMode"]).toEqual(base["global.processingMode"]);
        const json = serializePreset(toPreset(state, preset.name, preset.description, "default"));
        expect(deserializePreset(json).preset.params).toEqual(state);
        unique.add(json);
      }
      expect(unique.size, preset.id).toBe(3);
    }
    expect(previous["denoise.enabled"]?.value).toBe(true);
  });

  it.each([44100, 48000])("%i Hz 下全库三档输出有限、长度一致、峰值守限且保留左右声道", async (rate) => {
    const input = [signal(rate, 12543), signal(rate, 12543, -1)];
    const metricsBefore = measure(input, rate);
    for (const preset of BUILT_IN_PRESETS) {
      for (const { id } of PRESET_INTENSITIES) {
        const { state } = buildPresetState(preset, id);
        const result = await processProduct(input, rate, state, { metricsBefore, chunkSamples: 3001 });
        const label = `${preset.id}/${id}`;
        if (preset.id === "broadcast") expect(result.metricsAfter.lufs, label).toBeCloseTo(-23, 1);
        else expect(result.metricsAfter.lufs, label).toBeGreaterThanOrEqual(metricsBefore.lufs - 0.05);
        expect(
          result.samples.map((c) => c.length),
          label,
        ).toEqual([12543, 12543]);
        expect(result.metricsAfter.truePeakDbtp, label).toBeLessThanOrEqual(
          Number(state["loudness.targetTruePeakDbtp"]?.value) + 0.01,
        );
        expect(result.metricsAfter.clipping.count, label).toBe(0);
        expect(result.metricsAfter.sideMidDb, label).toBeGreaterThan(-80);
        expect(
          result.samples.every((c) => c.every(Number.isFinite) && c.slice(-120).some((v) => Math.abs(v) > 0.0001)),
          label,
        ).toBe(true);
      }
    }
  });

  it.each(["live-restore", "edm-impact", "strong-repair", "classroom"])(
    "%s 单声道短片与静音不丢失、不产生噪声",
    async (id) => {
      const params = settings(id);
      const result = await processProduct([signal(44100, 903)], 44100, params);
      expect(result.samples[0]).toHaveLength(903);
      expect(result.metricsAfter.peakDb).toBeGreaterThan(-60);
      const silence = await processProduct([new Float32Array(3000)], 48000, params);
      expect(silence.samples[0]?.every((x) => x === 0)).toBe(true);
    },
  );

  it("现场还原只扩展侧声道，低相关输入停止扩展", () => {
    const params = settings("live-restore");
    const input = [signal(48000, 12000), signal(48000, 12000, -1)];
    const metricsBefore = measure(input, 48000);
    const ctx = { sampleRate: 48000, totalSamples: 12000, inputStartSample: 0, channelCount: 2 };
    for (const correlation of [0.1, 0.95]) {
      const plan = basePlan({ input, params, sampleRate: 48000, metricsBefore: { ...metricsBefore, correlation } });
      const stereo = plan.stereo!;
      const stage = new StereoWidthStage(stereo.settings, 48000, 2, stereo.correlationBefore);
      const { output, warnings } = stage.push(input, ctx, null);
      if (correlation < 0.3) {
        expect(warnings).toContain("STEREO_CORRELATION_GUARD");
        expect(output).toEqual(input);
      } else {
        expect(measure(output, 48000).sideMidDb).toBeGreaterThan(metricsBefore.sideMidDb + 0.4);
        let delta = 0;
        for (let i = 0; i < 12000; i += 1) {
          delta = Math.max(delta, Math.abs(input[0]![i]! + input[1]![i]! - output[0]![i]! - output[1]![i]!));
        }
        expect(delta).toBeLessThan(1e-6);
      }
    }
  });

  it("电音保留工频附近的贝斯，并提高鼓点相对延音的幅度", async () => {
    const params = settings("edm-impact");
    const track = signal(48000, 48000, 0);
    for (let i = 24000; i < 24600; i += 1) track[i] = 0.7 * Math.sin((2 * Math.PI * (i - 24000)) / 16);
    const metrics = measure([track], 48000);
    const metricsBefore = { ...metrics, repair: { ...metrics.repair, hum50Db: 24, hum60Db: 22 } };
    const result = await processProduct([track], 48000, params, { metricsBefore });
    expect(result.warnings).not.toContain("DE_HUM_50");
    expect(result.warnings).not.toContain("DE_HUM_60");
    expect(result.metricsAfter.bands[1]!.energyDb).toBeGreaterThan(metrics.bands[1]!.energyDb - 0.5);
    const ratio = (channel: Float32Array) =>
      Math.max(...channel.slice(24200, 24550)) / Math.max(...channel.slice(18000, 22000));
    expect(ratio(result.samples[0]!)).toBeGreaterThan(ratio(track) * 1.12);
  });

  it.each(["live-restore", "edm-impact"])("%s 音乐片段分块重放一致，44.1 kHz 导出无削波", async (id) => {
    const { samples, sampleRate } = decodeWav(readFileSync("tests/fixtures/input/melodic.wav"));
    const input = samples.map((channel) => channel.subarray(0, 3 * sampleRate));
    const params = settings(id);
    params["output.sampleRate"] = { source: "user", value: "44100", reason: null };
    const whole = await processProduct(input, sampleRate, params);
    const chunked = await processProduct(input, sampleRate, params, { chunkSamples: 7777, onStage: () => undefined });
    expect(whole.deterministicFingerprint).toBe(chunked.deterministicFingerprint);
    const wav = decodeWav(buildWavExport(whole, params, null).bytes);
    expect(wav.sampleRate).toBe(44100);
    expect(measure(wav.samples, wav.sampleRate).truePeakDbtp).toBeLessThanOrEqual(-1);
  });
});
