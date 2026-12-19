/**
 * 流式测量：与整段 `measure()` 的一致性（分块任意、指标容差）。
 */
import { describe, expect, it } from "vitest";
import { measure } from "../../src/core/measure/index";
import { StreamingMeasurement } from "../../src/core/measure/streaming";
import { StreamingLoudness, StreamingTruePeak } from "../../src/core/measure/streaming-loudness";
import { integratedLufs, loudnessRange, truePeakDbtp } from "../../src/core/dsp/loudness";

const SAMPLE_RATE = 48000;

/**
 * 生成测试信号。
 *
 * @param seconds 时长
 * @param sampleRate 采样率
 * @returns 声道
 */
function signal(seconds: number, sampleRate = SAMPLE_RATE): Float32Array[] {
  const length = Math.round(sampleRate * seconds);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    left[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t) + 0.08 * Math.sin(2 * Math.PI * 1000 * t);
    right[i] = 0.22 * Math.sin(2 * Math.PI * 220 * t + 0.3) + 0.05 * Math.sin(2 * Math.PI * 3000 * t);
  }
  return [left, right];
}

/**
 * 以固定块长流式测量。
 *
 * @param channels 声道
 * @param block 块长
 * @param sampleRate 采样率
 * @returns 测量结果
 */
function streamMeasure(channels: readonly Float32Array[], block: number, sampleRate = SAMPLE_RATE) {
  const session = new StreamingMeasurement(sampleRate, channels.length, channels[0]?.length ?? 0);
  const total = channels[0]?.length ?? 0;
  for (let start = 0; start < total; start += block) {
    const end = Math.min(total, start + block);
    session.push(channels.map((channel) => channel.subarray(start, end)));
  }
  return session.finish();
}

describe("流式测量会话约束", () => {
  it("空块忽略、已推入计数可读", () => {
    const session = new StreamingMeasurement(SAMPLE_RATE, 2, 4);
    session.push([new Float32Array(0), new Float32Array(0)]);
    expect(session.processedSamples).toBe(0);
    session.push(signal(0.001).map((channel) => channel.subarray(0, 48)));
    expect(session.processedSamples).toBe(48);
    const result = session.finish();
    expect(result.samplesPerChannel).toBe(48);
  });

  it("声道不等长、重复结束、结束后推入均抛 DSP_INVALID_LENGTH", () => {
    const session = new StreamingMeasurement(SAMPLE_RATE, 2, 8);
    expect(() => session.push([new Float32Array(4), new Float32Array(3)])).toThrowError();
    session.finish();
    expect(() => session.finish()).toThrowError();
    expect(() => session.push([new Float32Array(1), new Float32Array(1)])).toThrowError();
  });

  it("非法采样率与声道数抛 PARAM_INVALID", () => {
    expect(() => new StreamingMeasurement(0, 2, 1)).toThrowError();
    expect(() => new StreamingMeasurement(SAMPLE_RATE, 0, 1)).toThrowError();
    expect(() => new StreamingMeasurement(SAMPLE_RATE, 3, 1)).toThrowError();
  });

  it("静音输入返回 -120 哨兵", () => {
    const session = new StreamingMeasurement(SAMPLE_RATE, 1, 4800);
    session.push([new Float32Array(4800)]);
    const result = session.finish();
    expect(result.lufs).toBe(-120);
    expect(result.truePeakDbtp).toBe(-120);
  });
});

describe("流式测量一致性", () => {
  it("峰值/RMS/削波/DC/静音与整段一致", () => {
    const channels = signal(2);
    const whole = measure(channels, SAMPLE_RATE);
    const chunked = streamMeasure(channels, 7001);
    expect(chunked.peakDb).toBeCloseTo(whole.peakDb, 1);
    expect(chunked.rmsDb).toBeCloseTo(whole.rmsDb, 1);
    expect(chunked.crestDb).toBeCloseTo(whole.crestDb, 1);
    expect(chunked.clipping.count).toBe(whole.clipping.count);
    expect(chunked.clipping.longestRun).toBe(whole.clipping.longestRun);
    expect(chunked.dcOffset.left).toBeCloseTo(whole.dcOffset.left, 6);
    expect(chunked.dcOffset.right).toBeCloseTo(whole.dcOffset.right, 6);
    expect(chunked.silenceRatio).toBeCloseTo(whole.silenceRatio, 6);
    expect(chunked.samplesPerChannel).toBe(whole.samplesPerChannel);
  });

  it("LUFS/LRA/真峰值在容差内一致", () => {
    const channels = signal(6);
    const whole = measure(channels, SAMPLE_RATE);
    const chunked = streamMeasure(channels, 12345);
    expect(Math.abs(chunked.lufs - whole.lufs)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(chunked.lra - whole.lra)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(chunked.truePeakDbtp - whole.truePeakDbtp)).toBeLessThanOrEqual(0.1);
  });

  it("频谱、立体声与修复诊断在容差内一致", () => {
    const channels = signal(3);
    const whole = measure(channels, SAMPLE_RATE);
    const chunked = streamMeasure(channels, 8192);
    expect(Math.abs(chunked.correlation - whole.correlation)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(chunked.sideMidDb - whole.sideMidDb)).toBeLessThanOrEqual(0.1);
    for (let index = 0; index < whole.bands.length; index += 1) {
      expect(Math.abs((chunked.bands[index]?.energyDb ?? 0) - (whole.bands[index]?.energyDb ?? 0))).toBeLessThanOrEqual(
        0.2,
      );
    }
    expect(Math.abs(chunked.mudDb - whole.mudDb)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(chunked.harshDb - whole.harshDb)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(chunked.hfCutoffHz - whole.hfCutoffHz)).toBeLessThanOrEqual(1);
    expect(Math.abs(chunked.repair.noiseFloorDb - whole.repair.noiseFloorDb)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(chunked.repair.sibilanceRatio - whole.repair.sibilanceRatio)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(chunked.repair.reverbRatio - whole.repair.reverbRatio)).toBeLessThanOrEqual(0.05);
    expect(chunked.repair.clicks.count).toBe(whole.repair.clicks.count);
    expect(chunked.repair.dropouts.count).toBe(whole.repair.dropouts.count);
    expect(Math.abs(chunked.stereoBand.low.widthDb - whole.stereoBand.low.widthDb)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(chunked.stereoBand.high.correlation - whole.stereoBand.high.correlation)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(chunked.stereoBand.monoLossDb - whole.stereoBand.monoLossDb)).toBeLessThanOrEqual(0.2);
  });

  it("流式响度/真峰值类可独立工作", () => {
    const channels = signal(2);
    const lufs = new StreamingLoudness(2, SAMPLE_RATE);
    const tp = new StreamingTruePeak(2);
    for (let start = 0; start < (channels[0]?.length ?? 0); start += 5000) {
      const chunk = channels.map((channel) => channel.subarray(start, Math.min(channel.length, start + 5000)));
      lufs.push(chunk);
      tp.push(chunk);
    }
    lufs.finish();
    expect(Math.abs(lufs.integratedLufs() - integratedLufs(channels, SAMPLE_RATE))).toBeLessThanOrEqual(0.1);
    expect(Math.abs(lufs.loudnessRange() - loudnessRange(channels, SAMPLE_RATE))).toBeLessThanOrEqual(0.1);
    expect(Math.abs(tp.finish() - truePeakDbtp(channels, SAMPLE_RATE))).toBeLessThanOrEqual(0.1);
  });

  it("非 48kHz 通过流式重采样对齐整段", () => {
    const channels = signal(2, 44100);
    const whole = measure(channels, 44100);
    const chunked = streamMeasure(channels, 9999, 44100);
    expect(Math.abs(chunked.lufs - whole.lufs)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(chunked.truePeakDbtp - whole.truePeakDbtp)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(chunked.rmsDb - whole.rmsDb)).toBeLessThanOrEqual(0.05);
  });
});
