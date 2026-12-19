import type { AudioSkill, SkillInput } from "./types";
import { loudnessRequest, programRequest } from "../loudness";

const modules = ["loudness", "peak", "eq", "dynamics", "filter"];

function planDelivery({ text, measurement: m, params }: SkillInput, codec: boolean) {
  const broadcast = /广播|电台|播出|r\s*128/i.test(text);
  const music = /流媒体|spotify|音乐母带/i.test(text);
  const request = loudnessRequest(text, m.lufs);
  const lufs = request.lufs ?? m.lufs;
  const peak = text.replaceAll("−", "-").match(/([+-]?\d+(?:\.\d+)?)\s*dbtp/i);
  const ceiling = peak ? Number(peak[1]) : codec || (music && lufs > -14) ? -2 : -1.5;
  const need = lufs - m.lufs;
  const headroom = ceiling - m.truePeakDbtp;
  const shortfall = Math.max(0, need - headroom);
  const tpGap = m.truePeakDbtp - m.peakDb;
  const patch: Record<string, unknown> = {
    "loudness.enabled": true,
    "loudness.normalize": true,
    ...(request.preserve ? {} : { "loudness.targetLufs": lufs }),
    "loudness.targetTruePeakDbtp": ceiling,
    "loudness.lraProtection": !broadcast,
  };
  if (codec || music || /保留动态|不压动态/.test(text)) patch["peak.clipMix"] = 0;
  if (codec || music) {
    for (const key of ["eq.enabled", "dynamics.enabled", "filter.autoRepair", "peak.declip"]) {
      if (params[key]?.source === "default" && (key !== "peak.declip" || !m.clipping.count)) patch[key] = false;
    }
    if (music && params["filter.highPassHz"]?.source === "default") patch["filter.highPassHz"] = 10;
  }
  const note = codec || music ? "沿用手调音色，停用默认均衡、压缩和自动修复。局部限峰后复测综合响度。" : "";
  return {
    evidence: `${request.preserve ? "保护输入响度" : "目标"} ${lufs} LUFS / ${ceiling} dBTP。原声真峰值比样本峰值高 ${tpGap.toFixed(2)} dB。按原声估算，所需增益 ${need.toFixed(2)} dB，峰值余量 ${headroom.toFixed(2)} dB。${shortfall > 0 ? `纯增益还差 ${shortfall.toFixed(2)} dB，勿用硬削波追响度。` : "纯增益预计可行，处理后复测。"}${note}`,
    patch,
    target: { lufs, truePeakDbtp: ceiling },
    tolerance: { lufs: broadcast ? 0.5 : music || codec ? 0.3 : 1 },
  };
}

export const programDelivery: AudioSkill = {
  id: "program-delivery",
  name: "节目响度交付",
  match: programRequest,
  instruction:
    "用完整节目门控积分响度评估交付，短片不能替代整集。区分广播 −23 LUFS、播客约 −16 LKFS 与平台播放归一化。不可把不同节目类型统一压成某个 LRA。处理后同时复测节目响度与真峰值。",
  modules,
  decide: (input) => planDelivery(input, false),
};

export const codecHeadroom: AudioSkill = {
  id: "codec-headroom",
  name: "编码余量与采样间峰值",
  match:
    /采样间峰值|样间峰值|编码余量|转码过载|真峰值|(?:降低|限制|控制|调整|设置)峰值|dBTP|(?:AAC|MP3).{0,8}(?:失真|过载|削波)/i,
  instruction:
    "将目标响度增益和可用真峰值余量分开算。二者差额为纯增益无法弥补的缺口，动态优先时不能靠硬削波补齐。重采样或有损编码可能重新产生过峰，需对最终解码 PCM 再测，不能把当前 WAV 读数当作转码认证。",
  modules,
  decide: (input) => planDelivery(input, true),
};
