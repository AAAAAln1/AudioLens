/**
 * 测量聚合：`measure()` 返回完整、可序列化、无 NaN 的测量结果。
 */
import limits from "../../../config/limits.json";
import { AudioLensError } from "../errors";
import { averagePowerSpectrum } from "../dsp/bands";
import { measureLoudness, truePeakDbtp } from "../dsp/loudness";
import { measureArtifacts } from "./artifacts";
import { measurePerformance } from "./performance";
import { measureRepairDiagnostics } from "./repair-diagnostics";
import { spectrumFromPower } from "./spectrum";
import { measureStereo } from "./stereo";
import { measureStereoBand } from "./stereo-band";
import type { MeasurementResult } from "./types";

/**
 * 把 -Infinity 映射为 -120，保证结果为有限数值。
 *
 * @param value 输入
 * @returns 有限值
 */
function finiteDb(value: number): number {
  if (!Number.isFinite(value)) {
    return -120;
  }
  return value;
}

/**
 * 测量入口。
 *
 * @param channels 每声道采样（不修改）
 * @param sampleRate 采样率
 * @returns 完整测量结果
 * @throws AudioLensError 声道数、采样率或长度非法
 */
export function measure(channels: readonly (Float32Array | Float64Array)[], sampleRate: number): MeasurementResult {
  if (channels.length < 1 || channels.length > limits.maxChannels) {
    throw new AudioLensError("PARAM_INVALID", `声道数非法：${channels.length}`);
  }
  if (!(sampleRate >= limits.minSampleRate && sampleRate <= limits.maxSampleRate)) {
    throw new AudioLensError("PARAM_INVALID", `采样率非法：${sampleRate}`);
  }
  let length = channels[0]?.length ?? 0;
  for (const channel of channels) {
    length = Math.min(length, channel.length);
  }

  let peak = 0;
  let sumSquares = 0;
  let totalSamples = 0;
  for (const channel of channels) {
    for (let i = 0; i < length; i += 1) {
      const value = channel[i] ?? 0;
      const absolute = Math.abs(value);
      if (absolute > peak) {
        peak = absolute;
      }
      sumSquares += value * value;
      totalSamples += 1;
    }
  }
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -120;
  const rms = totalSamples > 0 ? Math.sqrt(sumSquares / totalSamples) : 0;
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120;
  const crestDb = rms > 0 ? peakDb - rmsDb : 0;

  const power = averagePowerSpectrum(channels, 4096);
  const spectrum = spectrumFromPower(power, sampleRate, 4096);
  const artifacts = measureArtifacts(channels);
  const stereo = measureStereo(channels);
  const performance = measurePerformance(channels, sampleRate);
  const repair = measureRepairDiagnostics(channels, sampleRate, power);
  const stereoBand = measureStereoBand(channels, sampleRate);
  const loudness = measureLoudness(channels, sampleRate);

  return {
    schemaVersion: 1,
    sampleRate,
    channels: channels.length,
    samplesPerChannel: length,
    peakDb: finiteDb(peakDb),
    rmsDb: finiteDb(rmsDb),
    crestDb: finiteDb(crestDb),
    lufs: finiteDb(loudness.lufs),
    lra: finiteDb(loudness.lra),
    truePeakDbtp: finiteDb(truePeakDbtp(channels, sampleRate)),
    clipping: artifacts.clipping,
    dcOffset: artifacts.dcOffset,
    correlation: Number.isFinite(stereo.correlation) ? stereo.correlation : 1,
    sideMidDb: finiteDb(stereo.sideMidDb),
    silenceRatio: Number.isFinite(artifacts.silenceRatio) ? artifacts.silenceRatio : 0,
    bands: spectrum.bands,
    mudDb: finiteDb(spectrum.mudDb),
    harshDb: finiteDb(spectrum.harshDb),
    lowNullDb: finiteDb(spectrum.lowNullDb),
    hfCutoffHz: Number.isFinite(spectrum.hfCutoffHz) ? spectrum.hfCutoffHz : 0,
    resonances: spectrum.resonances,
    performance,
    repair,
    stereoBand,
  };
}
