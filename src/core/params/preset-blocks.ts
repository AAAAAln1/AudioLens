/**
 * 内置预设共用的参数块：响度/真峰值/软削波、语音动态 EQ、人声压缩。
 *
 * 从 builtin-presets.ts 拆出，保持单文件行数受控。
 */
/** 通用混音参数：响度 + 真峰值 + 软削波（所有增强预设共用）。 */
export const LOUDNESS_BLOCK = {
  "loudness.enabled": true,
  "loudness.normalize": true,
  "loudness.preserveInput": true,
  "loudness.targetLufs": -16,
  "loudness.targetTruePeakDbtp": -1.5,
  "loudness.lraProtection": true,
  "peak.softClipCeiling": 0.82,
  "peak.limiterMarginDb": 0.2,
  "peak.peakIterations": 4,
  "peak.clipType": "tanh",
  "peak.softClipKnee": 0.6,
  "peak.clipMix": 1,
  "peak.dcRemoval": true,
  "peak.declip": true,
  "eq.enabled": false,
  "eq.iterations": 1,
  "dynamics.enabled": false,
} as const;

/** 动态 EQ 两个 band：低中频去堆积 + 高频收敛。 */
export const DYNAMIC_EQ_SPEECH = {
  "dynamicEq.enabled": true,
  "dynamicEq.bandCount": 2,
  "dynamicEq.band1.frequencyHz": 280,
  "dynamicEq.band1.q": 1,
  "dynamicEq.band1.thresholdDb": -28,
  "dynamicEq.band1.ratio": 2,
  "dynamicEq.band1.rangeDb": -2.5,
  "dynamicEq.band1.attackSamples": 480,
  "dynamicEq.band1.releaseSamples": 7200,
  "dynamicEq.band1.sidechainHz": 280,
  "dynamicEq.band2.frequencyHz": 3200,
  "dynamicEq.band2.q": 1.4,
  "dynamicEq.band2.thresholdDb": -25,
  "dynamicEq.band2.ratio": 2,
  "dynamicEq.band2.rangeDb": -1.5,
  "dynamicEq.band2.attackSamples": 240,
  "dynamicEq.band2.releaseSamples": 4800,
  "dynamicEq.band2.sidechainHz": 3200,
} as const;

/** 人声压缩。 */
export const DIALOG_DYNAMICS = {
  "dynamics.enabled": true,
  "dynamics.thresholdDb": -25,
  "dynamics.maxBoostDb": 2.5,
  "dynamics.ratio": 2,
  "dynamics.attackSamples": 720,
  "dynamics.releaseSamples": 8160,
  "dynamics.bandCount": "1",
  "dynamics.lookaheadSamples": 0,
  "dynamics.stereoLink": true,
} as const;

export const MUSIC_BLOCK = {
  ...LOUDNESS_BLOCK,
  "loudness.targetLufs": -14,
  "peak.clipMix": 0,
  "peak.declip": false,
  "filter.autoRepair": false,
  "filter.highPassHz": 10,
  "filter.highPassQ": 0.8,
  "filter.monoBelowEnabled": false,
} as const;

export function deEss(frequencyHz: number, thresholdDb: number, rangeDb: number) {
  return {
    "deEsser.enabled": true,
    "deEsser.mode": "split",
    "deEsser.frequencyHz": frequencyHz,
    "deEsser.q": 0.8,
    "deEsser.thresholdDb": thresholdDb,
    "deEsser.rangeDb": rangeDb,
    "deEsser.attackSamples": 60,
    "deEsser.releaseSamples": 2880,
  };
}

export function cleanRoom(noiseDb: number, reverbDb: number) {
  return {
    "denoise.enabled": true,
    "denoise.mode": "wiener",
    "denoise.oversubtraction": 1.1,
    "denoise.floorDb": -14,
    "denoise.maxReductionDb": noiseDb,
    "denoise.noisePercentile": 7,
    "dereverb.enabled": reverbDb > 0,
    "dereverb.maxReductionDb": reverbDb,
    "dereverb.decayBias": 0.4,
    "dereverb.earlyPreserveSamples": 1680,
    "dereverb.mode": "spectral",
  };
}

// 频带边界与 config/reference-curve.json 一致。增益单位为 dB，0 保持原谱。
export function tone(gains: readonly number[]) {
  return {
    "eq.enabled": true,
    "eq.fixedGain": true,
    "eq.target": gains,
    "eq.maxBoost": Array<number>(17).fill(3),
    "eq.maxCut": Array<number>(17).fill(3),
    "eq.smoothingBins": 3,
    "eq.step": 1,
    "eq.iterations": 0,
  };
}
