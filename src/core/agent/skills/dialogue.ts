import thresholds from "../../../../config/diagnosis-thresholds.json";
import { cleanRoom, deEss } from "../../params/preset-blocks";
import type { AudioSkill, SkillInput } from "./types";

// 避免默认频谱匹配把刚压低的擦音再抬高。手调或已有预设明确指定的值保持不变。
function isolateDefaults(params: SkillInput["params"]) {
  const patch: Record<string, unknown> = {};
  for (const key of ["eq.enabled", "dynamics.enabled", "filter.autoRepair", "peak.clipMix"]) {
    if (params[key]?.source === "default") patch[key] = key === "peak.clipMix" ? 0 : false;
  }
  return patch;
}

export const dialogueRoom: AudioSkill = {
  id: "dialogue-room",
  name: "对白底噪与早期反射",
  match: /底噪|去混响|去回声|教室混响|房间反射|对白降噪|混响拖尾|尾音发水|远讲|远场人声|音乐噪声|早期反射/i,
  instruction:
    "区分稳态底噪与音节衰减。先在句间估计底噪，比较处理前后的信噪比，不能把整体降音量当成降噪。只收后期反射，保留辅音的早期能量。若尾字出现水声或泵动，先退降噪深度，勿叠加强去混响。",
  modules: ["denoise", "dereverb", "eq", "dynamics", "filter", "peak", "loudness"],
  decide({ measurement: m, intensity, text, params }) {
    const { snrDb, reverbRatio, noiseFloorDb } = m.repair;
    const noisy = snrDb < thresholds.snrLowDb || noiseFloorDb > thresholds.noiseFloorHighDbfs;
    const late = reverbRatio > thresholds.reverbRatioHigh;
    const protect = /水声|发水|金属|泵动|吞字|保留尾音/.test(text);
    // 本机 SNR 用帧电平 P90−P10 估计，连续发声时不能直接当作噪声样本。
    const uncertain = snrDb < 3 && m.silenceRatio < 0.01;
    const roomRequested = /混响|回声|房间反射|远讲|远场人声|早期反射/.test(text);
    const noiseRequested = /底噪|降噪|发水|音乐噪声/.test(text);
    const noise =
      !noiseRequested || /只去混响|不(?:要)?降噪/.test(text)
        ? 0
        : protect
          ? 2
          : Math.min(noisy && !uncertain ? 8 : 3, { light: 2, standard: 5, strong: 8 }[intensity]);
    const tail =
      !roomRequested || /保留混响|不(?:要)?去混响|只.{0,3}底噪/.test(text) || protect
        ? 0
        : late
          ? { light: 2, standard: 3, strong: 5 }[intensity]
          : /去混响|去回声/.test(text)
            ? 1
            : 0;
    const room = cleanRoom(noise, tail);
    const patch = isolateDefaults(params);
    for (const [key, value] of Object.entries(room)) {
      if (key.startsWith("denoise.") ? noise > 0 : tail > 0) patch[key] = value;
    }
    if (tail > 0) patch["dereverb.earlyPreserveSamples"] = Math.min(4800, Math.round(m.sampleRate * 0.035));
    if (noise > 0 && !uncertain && noisy && snrDb >= thresholds.snrLowDb) patch["denoise.noisePercentile"] = 10;
    if (/只去混响|不(?:要)?降噪/.test(text)) patch["denoise.enabled"] = false;
    if (/保留混响|不(?:要)?去混响|只.{0,3}底噪/.test(text)) patch["dereverb.enabled"] = false;
    return {
      evidence: `估计信噪比 ${snrDb.toFixed(1)} dB，噪声底 ${noiseFloorDb.toFixed(1)} dBFS，混响估计比 ${reverbRatio.toFixed(2)}。${uncertain ? "缺少可靠静段，限制降噪深度。" : ""}${noise ? `降噪上限 ${noise} dB。` : ""}${tail ? `后期反射衰减上限 ${tail} dB。` : "本轮不增加去混响。"}`,
      patch: noise || tail ? patch : {},
      target: {
        snrMin: snrDb + (noise > 0 && !protect ? 0.5 : -0.5),
        crestMin: m.crestDb - 2,
        ...(tail > 0 ? { reverbMax: Math.max(0, reverbRatio - 0.01) } : {}),
      },
    };
  },
};

export const splitSibilance: AudioSkill = {
  id: "split-sibilance",
  name: "分频齿音控制",
  match: /齿音|咝声|嘶音|喷麦齿声|de[ -]?ess|sibilan/i,
  instruction:
    "先分清短促擦音与持续存在的 2–4 kHz 硬度。齿音能量比只是全曲代理量，镲片也会触发。优先找 5–9 kHz 窄峰做分频衰减，旁路比较 s、sh 与元音交界处，若出现大舌头感应先减小动态衰减。",
  modules: ["deEsser", "eq", "dynamics", "filter", "peak", "loudness"],
  decide({ measurement: m, intensity, params }) {
    const ratio = m.repair.sibilanceRatio;
    const peak = m.resonances
      .filter(
        (r) =>
          r.frequencyHz >= 5000 &&
          r.frequencyHz <= 9000 &&
          r.gainDb >= thresholds.resonanceMinGainDb &&
          r.q >= thresholds.resonanceMinQ,
      )
      .sort((a, b) => b.gainDb - a.gainDb)[0];
    const center = peak ? Math.round(peak.frequencyHz / 100) * 100 : 6800;
    const threshold = Math.max(-42, Math.min(-22, Math.round(m.rmsDb - 16)));
    const depth = Math.min(
      ratio > thresholds.sibilanceRatioHigh ? 6 : 2,
      { light: 1.5, standard: 4, strong: 6 }[intensity],
    );
    return {
      evidence: `齿音能量比 ${ratio.toFixed(3)}。${peak ? "检测到窄峰" : "未定位窄峰，采用保守起点"} ${center} Hz，阈值 ${threshold} dB，最大衰减 ${depth} dB。`,
      patch: {
        ...isolateDefaults(params),
        ...deEss(center, threshold, -depth),
        "deEsser.attackSamples": Math.round(m.sampleRate * 0.001),
        "deEsser.releaseSamples": Math.round(m.sampleRate * 0.045),
      },
      target: { sibilanceMax: ratio * 0.95, harshMax: m.harshDb + 0.5 },
    };
  },
};
