/**
 * 诊断消息键与中文文案。
 *
 * 每个诊断码对应 `diagnosis.<code>.title` 与 `diagnosis.<code>.detail` 两个消息键。
 */
import type { DiagnosisCode } from "./types";

/** 消息键结构。 */
export interface MessageKeys {
  /** 标题键。 */
  readonly title: string;
  /** 详情键。 */
  readonly detail: string;
}

/** 全部诊断码的消息键。 */
export const MESSAGE_KEYS: Record<DiagnosisCode, MessageKeys> = {
  ARTIFACT_DC: { title: "diagnosis.ARTIFACT_DC.title", detail: "diagnosis.ARTIFACT_DC.detail" },
  TONE_MUD: { title: "diagnosis.TONE_MUD.title", detail: "diagnosis.TONE_MUD.detail" },
  TONE_HARSH: { title: "diagnosis.TONE_HARSH.title", detail: "diagnosis.TONE_HARSH.detail" },
  TONE_LOW_NULL: { title: "diagnosis.TONE_LOW_NULL.title", detail: "diagnosis.TONE_LOW_NULL.detail" },
  ARTIFACT_CLIPPING: { title: "diagnosis.ARTIFACT_CLIPPING.title", detail: "diagnosis.ARTIFACT_CLIPPING.detail" },
  DYNAMIC_CRUSHED: { title: "diagnosis.DYNAMIC_CRUSHED.title", detail: "diagnosis.DYNAMIC_CRUSHED.detail" },
  DYNAMIC_OK: { title: "diagnosis.DYNAMIC_OK.title", detail: "diagnosis.DYNAMIC_OK.detail" },
  DYNAMIC_WIDE: { title: "diagnosis.DYNAMIC_WIDE.title", detail: "diagnosis.DYNAMIC_WIDE.detail" },
  ARTIFACT_HF_CUTOFF: {
    title: "diagnosis.ARTIFACT_HF_CUTOFF.title",
    detail: "diagnosis.ARTIFACT_HF_CUTOFF.detail",
  },
  PERFORMANCE_REGULAR: { title: "diagnosis.PERFORMANCE_REGULAR.title", detail: "diagnosis.PERFORMANCE_REGULAR.detail" },
  STEREO_PHASE: { title: "diagnosis.STEREO_PHASE.title", detail: "diagnosis.STEREO_PHASE.detail" },
  SILENCE_RATIO: { title: "diagnosis.SILENCE_RATIO.title", detail: "diagnosis.SILENCE_RATIO.detail" },
  NOISE_FLOOR_HIGH: { title: "diagnosis.NOISE_FLOOR_HIGH.title", detail: "diagnosis.NOISE_FLOOR_HIGH.detail" },
  SNR_LOW: { title: "diagnosis.SNR_LOW.title", detail: "diagnosis.SNR_LOW.detail" },
  HUM_50: { title: "diagnosis.HUM_50.title", detail: "diagnosis.HUM_50.detail" },
  HUM_60: { title: "diagnosis.HUM_60.title", detail: "diagnosis.HUM_60.detail" },
  CLICK_DETECTED: { title: "diagnosis.CLICK_DETECTED.title", detail: "diagnosis.CLICK_DETECTED.detail" },
  DROPOUT_DETECTED: { title: "diagnosis.DROPOUT_DETECTED.title", detail: "diagnosis.DROPOUT_DETECTED.detail" },
  REVERB_HIGH: { title: "diagnosis.REVERB_HIGH.title", detail: "diagnosis.REVERB_HIGH.detail" },
  SIBILANCE_HIGH: { title: "diagnosis.SIBILANCE_HIGH.title", detail: "diagnosis.SIBILANCE_HIGH.detail" },
  PLOSIVE_HIGH: { title: "diagnosis.PLOSIVE_HIGH.title", detail: "diagnosis.PLOSIVE_HIGH.detail" },
  PHASE_COMB: { title: "diagnosis.PHASE_COMB.title", detail: "diagnosis.PHASE_COMB.detail" },
  STEREO_WIDTH_NARROW: {
    title: "diagnosis.STEREO_WIDTH_NARROW.title",
    detail: "diagnosis.STEREO_WIDTH_NARROW.detail",
  },
  STEREO_WIDTH_WIDE: { title: "diagnosis.STEREO_WIDTH_WIDE.title", detail: "diagnosis.STEREO_WIDTH_WIDE.detail" },
  MONO_COMPATIBILITY_LOW: {
    title: "diagnosis.MONO_COMPATIBILITY_LOW.title",
    detail: "diagnosis.MONO_COMPATIBILITY_LOW.detail",
  },
  TRANSIENT_WEAK: { title: "diagnosis.TRANSIENT_WEAK.title", detail: "diagnosis.TRANSIENT_WEAK.detail" },
  TRANSIENT_HARSH: { title: "diagnosis.TRANSIENT_HARSH.title", detail: "diagnosis.TRANSIENT_HARSH.detail" },
  SATURATION_NEEDED: { title: "diagnosis.SATURATION_NEEDED.title", detail: "diagnosis.SATURATION_NEEDED.detail" },
  REFERENCE_MISMATCH: { title: "diagnosis.REFERENCE_MISMATCH.title", detail: "diagnosis.REFERENCE_MISMATCH.detail" },
  SECTION_IMBALANCE: { title: "diagnosis.SECTION_IMBALANCE.title", detail: "diagnosis.SECTION_IMBALANCE.detail" },
};

/** 诊断中文文案。 */
export const MESSAGE_TEXT: Record<DiagnosisCode, { title: string; detail: string }> = {
  ARTIFACT_DC: {
    title: "直流偏移",
    detail: "信号存在直流偏移，会产生无用的超低频能量并占用动态余量。",
  },
  TONE_MUD: {
    title: "低中频堆积",
    detail: "150–400Hz 相对 1–4kHz 能量过高，声音发闷、浑浊。",
  },
  TONE_HARSH: {
    title: "高频刺耳",
    detail: "2–5kHz 相对参考曲线能量过高，容易出现听觉疲劳。",
  },
  TONE_LOW_NULL: {
    title: "低频空缺",
    detail: "80–200Hz 能量明显低于参考曲线，声音发虚、缺少支撑。",
  },
  ARTIFACT_CLIPPING: {
    title: "削波",
    detail: "存在达到满刻度的连续样本，波形顶部被压平，产生谐波失真。",
  },
  DYNAMIC_CRUSHED: {
    title: "动态被压扁",
    detail: "响度范围低于 6 LU，动态已被破坏，属于不可逆损伤。",
  },
  DYNAMIC_OK: {
    title: "动态正常",
    detail: "响度范围处于 6–14 LU 的合理区间。",
  },
  DYNAMIC_WIDE: {
    title: "动态偏宽",
    detail: "响度范围高于 14 LU，段落间响度差异较大，可通过自动化或压缩收敛。",
  },
  ARTIFACT_HF_CUTOFF: {
    title: "高频被切断",
    detail: "高频上限低于 16kHz，通常是编码或采样率造成的不可逆损失，需要带宽扩展。",
  },
  PERFORMANCE_REGULAR: {
    title: "节拍过于规整",
    detail: "节拍间隔与段落能量高度规整，属于演奏/素材层面问题，无法通过处理修复。",
  },
  STEREO_PHASE: {
    title: "立体声相位风险",
    detail: "左右声道相关系数低于 0.3，单声道兼容性差，可能产生相位抵消。",
  },
  SILENCE_RATIO: {
    title: "静音比例过高",
    detail: "超过一半的帧为静音，内容缺失，无法通过处理修复。",
  },
  NOISE_FLOOR_HIGH: {
    title: "噪声底偏高",
    detail: "安静帧的电平高于 -50dBFS，底噪会掩盖细节，可用降噪处理。",
  },
  SNR_LOW: {
    title: "信噪比偏低",
    detail: "有效声与噪声底差距过小，语音清晰度受限，建议降噪或重新录制。",
  },
  HUM_50: {
    title: "50Hz 电源哼声",
    detail: "50Hz 及其谐波能量突出，通常来自电源或接地问题，可用去嗡声处理。",
  },
  HUM_60: {
    title: "60Hz 电源哼声",
    detail: "60Hz 及其谐波能量突出，通常来自电源或接地问题，可用去嗡声处理。",
  },
  CLICK_DETECTED: {
    title: "检测到爆音",
    detail: "信号中存在突变尖峰，可能是数字错误或物理碰撞，可用去爆音修复。",
  },
  DROPOUT_DETECTED: {
    title: "检测到掉音",
    detail: "存在短暂的数字静音段，样本已缺失，无法通过处理恢复。",
  },
  REVERB_HIGH: {
    title: "混响偏多",
    detail: "尾音能量衰减缓慢，直达声清晰度下降，可用去混响处理。",
  },
  SIBILANCE_HIGH: {
    title: "齿音过重",
    detail: "5–9kHz 能量占比过高，齿音刺耳，可用去齿音处理。",
  },
  PLOSIVE_HIGH: {
    title: "爆破音过多",
    detail: "20–100Hz 瞬态能量突出，喷麦声明显，可用高通与去爆破音处理。",
  },
  PHASE_COMB: {
    title: "梳状滤波风险",
    detail: "低频相关度异常低而中高频正常，可能存在延时叠加造成的梳状滤波。",
  },
  STEREO_WIDTH_NARROW: {
    title: "声场偏窄",
    detail: "Side 能量明显不足，声音集中在中置，可适度加宽。",
  },
  STEREO_WIDTH_WIDE: {
    title: "声场偏宽",
    detail: "Side 能量过强，可能损失单声道兼容性，建议收窄。",
  },
  MONO_COMPATIBILITY_LOW: {
    title: "单声道兼容性差",
    detail: "折叠为单声道后电平损失超过 1dB，可能在手机外放等场景变薄。",
  },
  TRANSIENT_WEAK: {
    title: "瞬态偏弱",
    detail: "峰值因数偏低，打击感不足，可用瞬态整形增强起音。",
  },
  TRANSIENT_HARSH: {
    title: "瞬态过冲",
    detail: "峰值因数偏高，起音过于尖锐，可用瞬态整形收敛。",
  },
  SATURATION_NEEDED: {
    title: "建议增加饱和",
    detail: "信号密度偏低且缺少谐波，适度饱和可提升存在感。",
  },
  REFERENCE_MISMATCH: {
    title: "与参考曲偏差较大",
    detail: "17 段平衡与参考曲线差距明显，可用参考曲匹配靠拢。",
  },
  SECTION_IMBALANCE: {
    title: "段落响度不平衡",
    detail: "段落间能量差超过 2dB，可用分段自动化平衡。",
  },
};

/**
 * 获取某诊断码的标题键。
 *
 * @param code 诊断码
 * @returns 标题消息键
 */
export function titleKey(code: DiagnosisCode): string {
  return MESSAGE_KEYS[code].title;
}

/**
 * 获取某诊断码的详情键。
 *
 * @param code 诊断码
 * @returns 详情消息键
 */
export function detailKey(code: DiagnosisCode): string {
  return MESSAGE_KEYS[code].detail;
}
