import { buildPresetState, getBuiltInPreset } from "../../params/builtin-presets";
import { cloneValue } from "../../params/defaults";
import type { MeasurementResult } from "../../measure/types";
import type { AudioSkill, SkillInput } from "./types";

const modules = [
  "filter",
  "peak",
  "loudness",
  "eq",
  "dynamicEq",
  "saturation",
  "dynamics",
  "stereo",
  "denoise",
  "dereverb",
  "deEsser",
  "transient",
];

/** 相对能量必须先转为线性功率再相加，不能直接对 dB 求平均。 */
export function subEnergyDb(m: MeasurementResult): number {
  const ratio = m.bands.slice(0, 3).reduce((sum, band) => sum + 10 ** (band.energyDb / 10), 0);
  return 10 * Math.log10(Math.max(1e-12, ratio));
}

const templates = new Map<string, Readonly<Record<string, unknown>>>();

function musicTemplate(intensity: SkillInput["intensity"], id: "live-restore" | "edm-impact") {
  const key = `${id}:${intensity}`;
  const cached = templates.get(key);
  if (cached) return cached;
  const preset = getBuiltInPreset(id);
  if (!preset) throw new Error("缺少音乐预设");
  const { state, warnings } = buildPresetState(preset, intensity);
  if (warnings.length) throw new Error("预设与当前参数版本不一致");
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(preset.params)) patch[key] = state[key]?.value;
  // 关闭会改变攻击沿与尾韵的上一次处理，不重写用户的导出、诊断或分段设置。
  for (const module of ["dynamicEq", "denoise", "dereverb", "deEsser", "saturation", "transient", "stereo"]) {
    patch[`${module}.enabled`] = state[`${module}.enabled`]?.value;
  }
  patch["eq.onlyCut"] = false;
  patch["filter.lowPassEnabled"] = false;
  patch["filter.highPassOrder"] = "2";
  templates.set(key, Object.freeze(patch));
  return patch;
}

function musicPatch(input: SkillInput, id: "live-restore" | "edm-impact"): Record<string, unknown> {
  const template = musicTemplate(input.intensity, id);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(template)) patch[key] = cloneValue(template[key]);
  return patch;
}

export const liveSpace: AudioSkill = {
  id: "live-space",
  name: "现场声场与折叠保护",
  match:
    /现场还原|现场感|现场声场|演唱会|场馆尾韵|观众声|单声道折叠|立体声扩宽|拓宽声场|还原现场|空间包围感|mid\s*\/\s*side/i,
  instruction:
    "中置保持不动，只调整差分信号。全局相关度会掩盖分频相消，先查各段相关度与单声道折叠损失，再决定放宽哪一段。用等响 A/B 核对军鼓和主唱是否仍居中，勿把去混响用于观众尾韵。",
  modules,
  decide(input) {
    const m = input.measurement;
    const { mid, high, monoLossDb } = m.stereoBand;
    const patch = musicPatch(input, "live-restore");
    const locked = m.channels < 2 || m.sideMidDb <= -60 || m.correlation < 0.3 || monoLossDb >= 3;
    if (locked || mid.phaseRisk || mid.correlation < 0.3) patch["stereo.midWidth"] = 100;
    if (locked || high.phaseRisk || high.correlation < 0.3) patch["stereo.highWidth"] = 100;
    const widen = patch["stereo.midWidth"] !== 100 || patch["stereo.highWidth"] !== 100;
    patch["stereo.enabled"] = widen;
    const mode = !widen
      ? "暂停扩宽，仅调整音色与峰值"
      : `中高频宽度 ${patch["stereo.midWidth"]}% / ${patch["stereo.highWidth"]}%`;
    return {
      evidence: `${m.channels} 声道，整体相关度 ${m.correlation.toFixed(2)}，中高频相关度 ${mid.correlation.toFixed(2)} / ${high.correlation.toFixed(2)}，折叠损失 ${monoLossDb.toFixed(2)} dB。${mode}。`,
      patch,
      target: { truePeakDbtp: -1.5, monoLossMax: monoLossDb + 0.5, sideMin: m.sideMidDb + (widen ? 0.05 : -0.5) },
    };
  },
};

export const edmImpact: AudioSkill = {
  id: "edm-impact",
  name: "电音瞬态与次低频",
  match: /电音|电子舞曲|\bedm\b|\bdrop\b|底鼓|踢鼓|次低频|kick\s*和\s*bass/i,
  instruction:
    "分别检查 20–90 Hz 相对能量、峰值因数和真峰值。避免把 50/60 Hz 的调性贝斯当工频。快慢包络共用左右声道，峰值紧张时减少起音量而非压低延音。只判断整曲瞬态，不能声称已定位 Drop。",
  modules,
  decide(input) {
    const m = input.measurement;
    const patch = musicPatch(input, "edm-impact");
    const sub = subEnergyDb(m);
    const attack = Math.min(Number(patch["transient.attackDb"]), m.crestDb < 8 || m.clipping.ratio > 0.001 ? 1.5 : 4);
    patch["transient.attackDb"] = attack;
    patch["transient.fastSamples"] = Math.round(m.sampleRate * 0.0015);
    patch["transient.slowSamples"] = Math.round(m.sampleRate * 0.03);
    // 次低频已占大部分功率时，只减小额外提升，保留原始低频。
    if (sub > -2.5) {
      patch["eq.target"] = (patch["eq.target"] as number[]).map((db, i) => (i < 3 ? Math.min(0.6, db) : db));
    }
    return {
      evidence: `20–90 Hz 相对能量 ${sub.toFixed(2)} dB，峰值因数 ${m.crestDb.toFixed(2)} dB。起音 +${attack} dB，延音 0 dB，预留 2 dB 真峰值余量。对全曲生效。`,
      patch,
      target: { truePeakDbtp: -2, subMin: sub - 0.75, crestMin: m.crestDb + 0.25 },
    };
  },
};
