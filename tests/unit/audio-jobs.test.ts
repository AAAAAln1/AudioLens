/**
 * 音频任务：Worker 不可用时的主线程回退、进度与错误收敛。
 */
import { describe, expect, it, vi } from "vitest";
import { measureAudio, normalizeAudioError, processAudio, type ProcessProgress } from "../../src/app/audio-jobs";
import { AudioLensError } from "../../src/core/errors";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";

const SAMPLE_RATE = 48000;

/**
 * 生成测试信号。
 *
 * @param seconds 时长
 * @returns 声道
 */
function signal(seconds = 0.05): Float32Array[] {
  const length = Math.round(SAMPLE_RATE * seconds);
  const channel = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    channel[index] = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SAMPLE_RATE);
  }
  return [channel, channel.slice()];
}

/**
 * 关闭重型阶段的参数。
 *
 * @returns 参数
 */
function fastParams(): ParamState {
  let state = createDefaultState();
  state = setValue(state, "eq.enabled", false);
  state = setValue(state, "dynamics.enabled", false);
  state = setValue(state, "loudness.enabled", false);
  state = setValue(state, "filter.deEssEnabled", false);
  return state;
}

describe("音频任务回退", () => {
  it("measureAudio 无 Worker 时主线程测量", async () => {
    const measurement = await measureAudio(signal(), SAMPLE_RATE);
    expect(measurement.schemaVersion).toBe(1);
    expect(Number.isFinite(measurement.lufs)).toBe(true);
    expect(measurement.sampleRate).toBe(SAMPLE_RATE);
  });

  it("processAudio 竞赛链回退并逐阶段上报进度", async () => {
    const progress: ProcessProgress[] = [];
    const result = await processAudio(signal(), SAMPLE_RATE, fastParams(), {
      chain: "competition",
      onProgress: (info) => progress.push(info),
    });
    expect(result.stages).toHaveLength(13);
    expect(result.deterministicFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(progress).toHaveLength(13);
    expect(progress.at(-1)?.completedStages).toBe(13);
  });

  it("processAudio 产品链回退为 19 段", async () => {
    const result = await processAudio(signal(), SAMPLE_RATE, fastParams(), { chain: "product" });
    expect(result.stages).toHaveLength(19);
    expect(result.samples).toHaveLength(2);
  });

  it("复用 metricsBefore 且长度匹配时直接使用", async () => {
    const samples = signal();
    const measurement = await measureAudio(samples, SAMPLE_RATE);
    const result = await processAudio(samples, SAMPLE_RATE, fastParams(), {
      chain: "competition",
      metricsBefore: measurement,
    });
    expect(result.metricsBefore).toBe(measurement);
  });

  it("已中止信号立即抛 PROCESS_ABORTED", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      processAudio(signal(), SAMPLE_RATE, fastParams(), { chain: "competition", signal: controller.signal }),
    ).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
  });

  it("normalizeAudioError 保留类型化错误，其余回退", () => {
    expect(normalizeAudioError(new AudioLensError("PROCESS_ABORTED", "中止"), "WORKER_ERROR").code).toBe(
      "PROCESS_ABORTED",
    );
    expect(normalizeAudioError(new Error("worker 崩溃"), "WORKER_ERROR").code).toBe("WORKER_ERROR");
    expect(normalizeAudioError("字符串错误", "DECODE_FAILED").code).toBe("DECODE_FAILED");
  });

  it("非法参数返回 PARAM_INVALID", async () => {
    const invalid: ParamState = {
      ...fastParams(),
      "loudness.targetLufs": { value: 999, source: "user", reason: null },
    };
    await expect(processAudio(signal(), SAMPLE_RATE, invalid, { chain: "competition" })).rejects.toMatchObject({
      code: "PARAM_INVALID",
    });
    const spy = vi.fn();
    await expect(
      processAudio(signal(), SAMPLE_RATE, invalid, { chain: "competition", onProgress: spy }),
    ).rejects.toBeInstanceOf(AudioLensError);
    expect(spy).not.toHaveBeenCalled();
  });
});
