/**
 * 伪影测量：削波、DC 偏移、静音比例。
 */
import diagnosisThresholds from "../../../config/diagnosis-thresholds.json";
import type { ClippingMeasurement, DcOffsetMeasurement } from "./types";

const SILENCE_FRAME = 1024;
const SILENCE_RMS_DB = -60;

/** 伪影测量结果。 */
export interface ArtifactMeasurement {
  /** 削波。 */
  readonly clipping: ClippingMeasurement;
  /** DC 偏移。 */
  readonly dcOffset: DcOffsetMeasurement;
  /** 静音比例。 */
  readonly silenceRatio: number;
}

/**
 * 计算伪影测量。
 *
 * @param channels 声道数组
 * @param clippingLevel 削波阈值，默认取 config/diagnosis-thresholds.json
 * @returns 伪影测量结果
 */
export function measureArtifacts(
  channels: readonly (Float32Array | Float64Array)[],
  clippingLevel = diagnosisThresholds.clippingLevel,
): ArtifactMeasurement {
  let count = 0;
  let longestRun = 0;
  let totalSamples = 0;
  const means: number[] = [];
  for (const channel of channels) {
    let run = 0;
    let sum = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const value = channel[i] ?? 0;
      sum += value;
      if (Math.abs(value) >= clippingLevel) {
        count += 1;
        run += 1;
        if (run > longestRun) {
          longestRun = run;
        }
      } else {
        run = 0;
      }
    }
    means.push(channel.length > 0 ? sum / channel.length : 0);
    totalSamples += channel.length;
  }
  const ratio = totalSamples > 0 ? count / totalSamples : 0;
  const left = means[0] ?? 0;
  const right = means[1] ?? 0;
  const dcOffset: DcOffsetMeasurement = {
    left,
    right,
    maxAbs: Math.max(Math.abs(left), Math.abs(right)),
  };

  const first = channels[0];
  const frameCount = first ? Math.floor(first.length / SILENCE_FRAME) : 0;
  let silentFrames = 0;
  const silenceThreshold = Math.pow(10, SILENCE_RMS_DB / 20);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let energy = 0;
    let samples = 0;
    for (const channel of channels) {
      for (let i = frame * SILENCE_FRAME; i < (frame + 1) * SILENCE_FRAME; i += 1) {
        const value = channel[i] ?? 0;
        energy += value * value;
        samples += 1;
      }
    }
    const rms = samples > 0 ? Math.sqrt(energy / samples) : 0;
    if (rms < silenceThreshold) {
      silentFrames += 1;
    }
  }
  const silenceRatio = frameCount > 0 ? silentFrames / frameCount : 0;

  return {
    clipping: { count, longestRun, ratio },
    dcOffset,
    silenceRatio,
  };
}
