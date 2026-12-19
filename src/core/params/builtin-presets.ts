/**
 * 内置音频预设，含「通用音质增强」。
 *
 * 每个预设只写入当前产品链真实消费的参数；强度缩放后重新做单值、
 * 步长与交叉约束校验，不越界、不破坏约束。
 */
import { AudioLensError } from "../errors";
import { isParamAvailable } from "./consumers";
import { cloneValue, createDefaultState } from "./defaults";
import {
  cleanRoom,
  deEss,
  DIALOG_DYNAMICS,
  DYNAMIC_EQ_SPEECH,
  LOUDNESS_BLOCK,
  MUSIC_BLOCK,
  tone,
} from "./preset-blocks";
import { PARAM_SCHEMA_MAP } from "./schema/index";
import type { ParamState } from "./types";
import { validateState, validateValue } from "./validate";
/** 预设分类。 */
export type BuiltInPresetCategory = "enhance" | "voice" | "broadcast" | "music" | "repair";

/** 强度。 */
export type PresetIntensity = "light" | "standard" | "strong";

/** 强度顺序与缩放因子。 */
export const PRESET_INTENSITIES: readonly { id: PresetIntensity; factor: number; label: string }[] = [
  { id: "light", factor: 0.6, label: "轻" },
  { id: "standard", factor: 1, label: "标准" },
  { id: "strong", factor: 1.35, label: "强" },
];

/** 内置预设定义。 */
export interface BuiltInPreset {
  /** 唯一 ID。 */
  readonly id: string;
  /** 中文名称。 */
  readonly name: string;
  /** 一句话说明。 */
  readonly description: string;
  /** 分类。 */
  readonly category: BuiltInPresetCategory;
  /** 版本号。 */
  readonly version: number;
  /** 是否支持强度。 */
  readonly supportsIntensity: boolean;
  /** 标准强度参数（键 → 值）。 */
  readonly params: Readonly<Record<string, unknown>>;
  /** 参与强度缩放的数值或增益曲线。 */
  readonly scaled: readonly string[];
}

/** 全部内置预设。 */
export const BUILT_IN_PRESETS: readonly BuiltInPreset[] = [
  {
    id: "general-enhance",
    name: "通用音质增强",
    description: "适合日常录音，按原声收减浑浊和刺耳频段，平衡轻声与重音。",
    category: "enhance",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...DYNAMIC_EQ_SPEECH,
      ...DIALOG_DYNAMICS,
      ...deEss(6800, -26, -2),
      "filter.highPassHz": 75,
      "dynamicEq.band2.thresholdDb": -30,
      "dynamicEq.band2.rangeDb": -3,
      "eq.enabled": true,
      "eq.onlyCut": true,
      "eq.maxCut": [0, 0, 0, 1, 1, 4, 4, 4, 1, 1, 1, 1, 4, 4, 4, 1, 0],
      "peak.softClipKnee": 0.5,
      "saturation.enabled": true,
      "saturation.type": "tape",
      "saturation.driveDb": 1.5,
      "saturation.mix": 0.1,
      "dynamics.maxBoostDb": 1.5,
    },
    scaled: [
      "deEsser.rangeDb",
      "eq.maxCut",
      "saturation.mix",
      "dynamicEq.band1.rangeDb",
      "dynamicEq.band2.rangeDb",
      "dynamics.maxBoostDb",
    ],
  },
  {
    id: "vocal-clarity",
    name: "人声清晰",
    description: "收紧低中频，突出咬字轮廓，柔化尖锐的辅音。",
    category: "voice",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...DYNAMIC_EQ_SPEECH,
      ...DIALOG_DYNAMICS,
      ...deEss(6900, -29, -3),
      ...tone([0, 0, 0, 0, 0, -0.4, -1, -0.9, -0.4, 0, 0.3, 0.8, 1.4, 1, 0.4, 0, 0.5]),
      "filter.highPassHz": 72,
    },
    scaled: [
      "eq.target",
      "deEsser.rangeDb",
      "dynamicEq.band1.rangeDb",
      "dynamicEq.band2.rangeDb",
      "dynamics.maxBoostDb",
    ],
  },
  {
    id: "podcast",
    name: "播客",
    description: "保留近讲的温暖感，拉近轻声与重音，默认保持输入响度。",
    category: "voice",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...DIALOG_DYNAMICS,
      ...deEss(6500, -30, -3.5),
      ...tone([0, 0, 0, 0.2, 0.5, 0.2, -0.4, -0.9, -0.5, 0, 0, 0.4, 0.8, 0.5, 0, 0, 0.2]),
      "filter.highPassHz": 65,
      "dynamics.thresholdDb": -22,
      "dynamics.maxBoostDb": 3,
      "loudness.lraProtection": false,
    },
    scaled: ["eq.target", "deEsser.rangeDb", "dynamics.maxBoostDb"],
  },
  {
    id: "classroom",
    name: "课堂录音",
    description: "减轻教室底噪与拖尾，保留字头和较远的讲解声。",
    category: "voice",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...DYNAMIC_EQ_SPEECH,
      ...DIALOG_DYNAMICS,
      ...deEss(7000, -26, -2),
      ...cleanRoom(5, 3),
      ...tone([0, 0, 0, -0.3, -0.5, -0.7, -1, -0.7, 0, 0, 0.4, 0.9, 1.2, 0.8, 0.2, 0, 0]),
      "filter.highPassHz": 82,
      "dynamics.maxBoostDb": 1.5,
    },
    scaled: [
      "eq.target",
      "deEsser.rangeDb",
      "denoise.maxReductionDb",
      "dereverb.maxReductionDb",
      "dynamics.maxBoostDb",
    ],
  },
  {
    id: "interview",
    name: "社团采访",
    description: "减轻户外低频轰鸣与持续底噪，保留对话的语气起伏。",
    category: "voice",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...DIALOG_DYNAMICS,
      ...deEss(6700, -28, -2.5),
      ...cleanRoom(4, 0),
      "filter.highPassHz": 88,
      "dynamics.maxBoostDb": 2,
      "dynamics.releaseSamples": 10560,
    },
    scaled: ["deEsser.rangeDb", "denoise.maxReductionDb", "dynamics.maxBoostDb"],
  },
  {
    id: "music",
    name: "音乐",
    description: "轻收低中频，添一点空气感，保持原曲的声像和强弱对比。",
    category: "music",
    version: 2,
    supportsIntensity: true,
    params: {
      ...MUSIC_BLOCK,
      ...tone([0, 0.3, 0.4, 0.3, 0, -0.2, -0.5, -0.4, -0.2, 0, 0, 0.2, 0.3, 0, 0, 0.3, 0.6]),
    },
    scaled: ["eq.target"],
  },
  {
    id: "live-restore",
    name: "现场还原",
    description: "保留观众声与场馆尾韵，舒展立体声空间，稳住舞台中央的人声。",
    category: "music",
    version: 1,
    supportsIntensity: true,
    params: {
      ...MUSIC_BLOCK,
      ...tone([0, 0.6, 0.9, 0.7, 0.3, 0, -0.5, -0.8, -0.4, 0, 0.1, 0.4, 0.6, 0.2, 0, 0.5, 0.9]),
      "loudness.targetLufs": -16,
      "filter.highPassHz": 18,
      "filter.highPassQ": 0.707,
      "stereo.enabled": true,
      "stereo.width": 100,
      "stereo.lowWidth": 100,
      "stereo.midWidth": 109,
      "stereo.highWidth": 114,
      "stereo.monoBelowHz": 0,
      "stereo.correlationGuard": true,
    },
    scaled: ["eq.target", "stereo.midWidth", "stereo.highWidth"],
  },
  {
    id: "edm-impact",
    name: "电音专属",
    description: "保留深潜低频，突出底鼓起音与合成器轮廓，让 Drop 更有冲击力。",
    category: "music",
    version: 1,
    supportsIntensity: true,
    params: {
      ...MUSIC_BLOCK,
      ...tone([1.5, 1.9, 1.7, 1.1, 0.6, 0.3, 0.1, 0, 0.2, 0.4, 0.5, 0.7, 1, 1.2, 0.7, 0.8, 1.1]),
      "loudness.targetTruePeakDbtp": -2,
      "transient.enabled": true,
      "transient.attackDb": 3,
      "transient.sustainDb": 0,
      "transient.sensitivity": 0.55,
      "transient.fastSamples": 72,
      "transient.slowSamples": 1440,
    },
    scaled: ["eq.target", "transient.attackDb"],
  },
  {
    id: "broadcast",
    name: "广播",
    description: "广播对白以 −23 LUFS 为目标，控制齿音并留出真峰值余量。",
    category: "broadcast",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      "loudness.preserveInput": false,
      "loudness.targetLufs": -23,
      "loudness.lraProtection": false,
      ...DYNAMIC_EQ_SPEECH,
      ...DIALOG_DYNAMICS,
      ...deEss(6700, -29, -3),
      "filter.highPassHz": 70,
      "dynamics.thresholdDb": -23,
      "dynamics.maxBoostDb": 3,
      "dynamics.ratio": 2.5,
      "dynamics.releaseSamples": 10080,
    },
    scaled: ["deEsser.rangeDb", "dynamics.maxBoostDb", "dynamicEq.band1.rangeDb", "dynamicEq.band2.rangeDb"],
  },
  {
    id: "light-repair",
    name: "轻修复",
    description: "减轻轻微底噪和低频振动，保留原始音色与自然停顿。",
    category: "repair",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...cleanRoom(2, 0),
      "filter.highPassHz": 40,
      "peak.clipMix": 0,
    },
    scaled: ["denoise.maxReductionDb"],
  },
  {
    id: "strong-repair",
    name: "强修复",
    description: "针对明显底噪、混响与齿音。若尾音变薄，可切换到轻档。",
    category: "repair",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...cleanRoom(9, 4),
      ...deEss(6800, -29, -4),
      ...DYNAMIC_EQ_SPEECH,
      "filter.highPassHz": 75,
      "denoise.oversubtraction": 1.4,
      "denoise.noisePercentile": 10,
    },
    scaled: [
      "deEsser.rangeDb",
      "denoise.maxReductionDb",
      "dereverb.maxReductionDb",
      "dynamicEq.band1.rangeDb",
      "dynamicEq.band2.rangeDb",
    ],
  },
  {
    id: "deess",
    name: "去齿音",
    description: "只在齿音突出的瞬间压低高频，保留元音与低频主体。",
    category: "repair",
    version: 2,
    supportsIntensity: true,
    params: {
      ...LOUDNESS_BLOCK,
      ...deEss(6800, -31, -5),
      "filter.highPassHz": 12,
      "filter.autoRepair": false,
      "peak.declip": false,
      "peak.clipMix": 0,
      "deEsser.attackSamples": 48,
      "deEsser.releaseSamples": 2160,
    },
    scaled: ["deEsser.rangeDb"],
  },
];

/**
 * 按 schema 量化到步长。
 *
 * @param key 参数键
 * @param value 数值
 * @returns 量化值
 */
function quantize(key: string, value: number): number {
  const definition = PARAM_SCHEMA_MAP[key];
  if (!definition || definition.step === undefined || definition.step <= 0 || definition.min === undefined) {
    return value;
  }
  const steps = Math.round((value - definition.min) / definition.step);
  return Number((definition.min + steps * definition.step).toFixed(6));
}

/**
 * 强度缩放。
 *
 * @param preset 预设
 * @param intensity 强度
 * @returns 缩放后的参数（不校验）
 */
export function scalePresetParams(
  preset: BuiltInPreset,
  intensity: PresetIntensity,
): { readonly params: Record<string, unknown>; readonly factor: number } {
  const entry = PRESET_INTENSITIES.find((item) => item.id === intensity) ?? PRESET_INTENSITIES[1];
  const factor = preset.supportsIntensity ? (entry?.factor ?? 1) : 1;
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(preset.params)) {
    if (factor !== 1 && preset.scaled.includes(key) && Array.isArray(value)) {
      params[key] = value.map((gain: number) => Number((gain * factor).toFixed(3)));
      continue;
    }
    if (factor !== 1 && preset.scaled.includes(key) && typeof value === "number") {
      const definition = PARAM_SCHEMA_MAP[key];
      // 宽度以原始声场 100% 为基准，轻档只减小扩展幅度。
      const neutral = key.startsWith("stereo.") ? 100 : 0;
      const scaled = neutral + (value - neutral) * factor;
      const clamped = Math.min(
        definition?.max ?? Number.POSITIVE_INFINITY,
        Math.max(definition?.min ?? Number.NEGATIVE_INFINITY, scaled),
      );
      params[key] = quantize(key, clamped);
      continue;
    }
    params[key] = cloneValue(value);
  }
  return { params, factor };
}

/**
 * 构造应用预设后的完整参数状态。
 *
 * @param preset 预设
 * @param intensity 强度
 * @param base 当前参数（缺省为默认状态）
 * @returns 新状态与警告
 * @throws AudioLensError PRESET_INVALID 预设或缩放后参数非法
 */
export function buildPresetState(
  preset: BuiltInPreset,
  intensity: PresetIntensity,
  base?: ParamState,
): { readonly state: ParamState; readonly warnings: readonly string[] } {
  const { params } = scalePresetParams(preset, intensity);
  const warnings: string[] = [];
  // 场景预设独立构建处理链，避免上一次的修复、分频和自动化改变试听结果。
  const next = createDefaultState();
  for (const [key, entry] of Object.entries(base ?? {})) {
    if (/^(output|global|diagnosis|sections)\./.test(key)) {
      next[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
    }
  }
  for (const [key, value] of Object.entries(params)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      warnings.push(`未知参数：${key}`);
      continue;
    }
    if (!isParamAvailable(key, "product")) {
      warnings.push(`参数 ${key} 在当前处理链没有消费者`);
      continue;
    }
    const validation = validateValue(definition, value);
    if (!validation.ok) {
      throw new AudioLensError("PRESET_INVALID", `预设 ${preset.id} 的参数 ${key} 非法：${validation.message}`);
    }
    next[key] = {
      value: cloneValue(value),
      source: "derived",
      reason: `内置预设：${preset.name}`,
    };
  }
  // 普通场景沿用手调目标及其开关，明确指定交付响度的预设使用自己的设置。
  if (params["loudness.preserveInput"] === true && base) {
    const target = base["loudness.targetLufs"];
    const preserve = base["loudness.preserveInput"];
    if (target?.source === "user") next["loudness.targetLufs"] = { ...target };
    if (preserve && (preserve.source === "user" || target?.source === "user")) {
      next["loudness.preserveInput"] = { ...preserve };
    }
  }
  const stateResult = validateState(next);
  if (!stateResult.ok) {
    throw new AudioLensError("PRESET_INVALID", `预设 ${preset.id} 违反参数约束：${stateResult.message}`);
  }
  return { state: next, warnings };
}

/**
 * 内置预设自检：所有键存在、可用、单值与交叉约束均合法。
 *
 * @returns 错误列表（空表示全部合法）
 */
export function validateBuiltInPresets(): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const base = createDefaultState();
  for (const preset of BUILT_IN_PRESETS) {
    if (ids.has(preset.id)) {
      errors.push(`预设 ID 重复：${preset.id}`);
    }
    ids.add(preset.id);
    if (preset.version < 1) {
      errors.push(`预设版本非法：${preset.id}`);
    }
    for (const key of Object.keys(preset.params)) {
      if (!PARAM_SCHEMA_MAP[key]) {
        errors.push(`预设 ${preset.id} 引用未知参数：${key}`);
      } else if (!isParamAvailable(key, "product")) {
        errors.push(`预设 ${preset.id} 引用无消费者参数：${key}`);
      }
    }
    for (const intensity of PRESET_INTENSITIES) {
      try {
        buildPresetState(preset, intensity.id, base);
      } catch (error) {
        errors.push(
          `预设 ${preset.id}（${intensity.id}）非法：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  if (!BUILT_IN_PRESETS.some((preset) => preset.id === "general-enhance")) {
    errors.push("缺少通用音质增强预设");
  }
  if (BUILT_IN_PRESETS.length < 12) {
    errors.push(`内置预设不足 12 个：${BUILT_IN_PRESETS.length}`);
  }
  return errors;
}

/**
 * 按 ID 查找内置预设。
 *
 * @param id ID
 * @returns 预设或 null
 */
export function getBuiltInPreset(id: string): BuiltInPreset | null {
  return BUILT_IN_PRESETS.find((preset) => preset.id === id) ?? null;
}
