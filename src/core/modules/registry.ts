/**
 * 模块注册表（Phase 13）：19 个链路阶段的唯一模块来源。
 */
import { PARAM_SCHEMA } from "../params/schema/index";
import type { AudioModuleDefinition, ParamSchemaView, RegistryValidationResult } from "./types";

/** 注册表版本。 */
export const REGISTRY_VERSION = 1;

/** 动态 EQ 参数键。 */
const DYNAMIC_EQ_KEYS: readonly string[] = [
  "dynamicEq.enabled",
  "dynamicEq.bandCount",
  ...Array.from({ length: 6 }, (_, index) => index + 1).flatMap((band) => [
    `dynamicEq.band${band}.frequencyHz`,
    `dynamicEq.band${band}.q`,
    `dynamicEq.band${band}.thresholdDb`,
    `dynamicEq.band${band}.ratio`,
    `dynamicEq.band${band}.rangeDb`,
    `dynamicEq.band${band}.attackSamples`,
    `dynamicEq.band${band}.releaseSamples`,
    `dynamicEq.band${band}.sidechainHz`,
  ]),
];

/** 全部模块，按 stage 升序。 */
export const MODULE_REGISTRY: readonly AudioModuleDefinition[] = [
  {
    id: "input-gain-dc",
    name: "输入增益与 DC",
    stage: 0,
    params: ["peak.dcRemoval"],
    requires: [],
    conflicts: [],
    cpuCost: "low",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "declip",
    name: "Declip",
    stage: 1,
    params: ["peak.declip", "declip.mode", "declip.maxRun", "declip.arOrder", "declip.blend"],
    requires: ["input-gain-dc"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "de-click",
    name: "De-click",
    stage: 2,
    params: ["filter.autoRepair"],
    requires: ["declip"],
    conflicts: [],
    cpuCost: "low",
    latencySamples: 0,
    deterministic: true,
    profile: "product",
  },
  {
    id: "de-hum",
    name: "De-hum",
    stage: 3,
    params: ["filter.autoRepair"],
    requires: ["de-click"],
    conflicts: [],
    cpuCost: "low",
    latencySamples: 0,
    deterministic: true,
    profile: "product",
  },
  {
    id: "denoise",
    name: "降噪",
    stage: 4,
    params: [
      "denoise.enabled",
      "denoise.mode",
      "denoise.oversubtraction",
      "denoise.floorDb",
      "denoise.maxReductionDb",
      "denoise.noisePercentile",
    ],
    requires: ["de-hum"],
    conflicts: [],
    cpuCost: "high",
    latencySamples: 2048,
    deterministic: true,
    profile: "product",
  },
  {
    id: "dereverb",
    name: "去混响",
    stage: 5,
    params: [
      "dereverb.enabled",
      "dereverb.maxReductionDb",
      "dereverb.decayBias",
      "dereverb.earlyPreserveSamples",
      "dereverb.mode",
    ],
    requires: ["denoise"],
    conflicts: [],
    cpuCost: "high",
    latencySamples: 2048,
    deterministic: true,
    profile: "product",
  },
  {
    id: "filters",
    name: "高通/低通",
    stage: 6,
    params: [
      "filter.highPassHz",
      "filter.highPassOrder",
      "filter.highPassQ",
      "filter.lowPassEnabled",
      "filter.lowPassHz",
      "filter.lowPassQ",
    ],
    requires: ["dereverb"],
    conflicts: [],
    cpuCost: "low",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "mono-below",
    name: "低频单声道化",
    stage: 7,
    params: ["filter.monoBelowEnabled", "filter.monoBelowHz"],
    requires: ["filters"],
    conflicts: [],
    cpuCost: "low",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "dynamic-eq",
    name: "动态 EQ",
    stage: 8,
    params: DYNAMIC_EQ_KEYS,
    requires: ["mono-below"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 4800,
    deterministic: true,
    profile: "product",
  },
  {
    id: "closed-loop-eq",
    name: "17 段闭环 EQ",
    stage: 9,
    params: [
      "eq.enabled",
      "eq.iterations",
      "eq.step",
      "eq.smoothingBins",
      "eq.onlyCut",
      "eq.fftSize",
      "eq.fixedGain",
      "eq.target",
      "eq.maxBoost",
      "eq.maxCut",
    ],
    requires: ["dynamic-eq"],
    conflicts: [],
    cpuCost: "high",
    latencySamples: 4096,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "de-esser",
    name: "De-esser",
    stage: 10,
    params: [
      "deEsser.enabled",
      "deEsser.frequencyHz",
      "deEsser.q",
      "deEsser.thresholdDb",
      "deEsser.rangeDb",
      "deEsser.attackSamples",
      "deEsser.releaseSamples",
      "deEsser.mode",
    ],
    requires: ["closed-loop-eq"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "product",
  },
  {
    id: "transient",
    name: "瞬态整形",
    stage: 11,
    params: [
      "transient.enabled",
      "transient.attackDb",
      "transient.sustainDb",
      "transient.sensitivity",
      "transient.fastSamples",
      "transient.slowSamples",
    ],
    requires: ["de-esser"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "product",
  },
  {
    id: "saturation",
    name: "饱和",
    stage: 12,
    params: [
      "saturation.enabled",
      "saturation.type",
      "saturation.driveDb",
      "saturation.mix",
      "saturation.oversampling",
    ],
    requires: ["transient"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "product",
  },
  {
    id: "multiband-compression",
    name: "多段压缩",
    stage: 13,
    params: [
      "dynamics.enabled",
      "dynamics.thresholdDb",
      "dynamics.maxBoostDb",
      "dynamics.ratio",
      "dynamics.attackSamples",
      "dynamics.releaseSamples",
      "dynamics.bandCount",
      "dynamics.crossoverHz",
      "dynamics.lookaheadSamples",
      "dynamics.stereoLink",
    ],
    requires: ["saturation"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "upward-compression",
    name: "向上压缩",
    stage: 14,
    params: ["dynamics.maxBoostDb", "dynamics.thresholdDb", "dynamics.ratio"],
    requires: ["multiband-compression"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "stereo-width",
    name: "立体声宽度",
    stage: 15,
    params: [
      "stereo.enabled",
      "stereo.width",
      "stereo.monoBelowHz",
      "stereo.lowWidth",
      "stereo.midWidth",
      "stereo.highWidth",
      "stereo.correlationGuard",
    ],
    requires: ["upward-compression"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "product",
  },
  {
    id: "loudness",
    name: "响度归一",
    stage: 16,
    params: [
      "loudness.enabled",
      "loudness.normalize",
      "loudness.preserveInput",
      "loudness.targetLufs",
      "loudness.targetTruePeakDbtp",
      "loudness.lraProtection",
      "peak.limiterMarginDb",
      "peak.peakIterations",
    ],
    requires: ["stereo-width"],
    conflicts: [],
    cpuCost: "high",
    latencySamples: 192,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "soft-clip-peak",
    name: "软削波与峰值收敛",
    stage: 17,
    params: ["peak.softClipKnee", "peak.softClipCeiling", "peak.clipType", "peak.clipMix", "peak.oversampling"],
    requires: ["loudness"],
    conflicts: [],
    cpuCost: "medium",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
  {
    id: "output",
    name: "输出",
    stage: 18,
    params: ["output.format", "output.bitDepth", "output.sampleRate", "output.dither", "output.metadataPreserve"],
    requires: ["soft-clip-peak"],
    conflicts: [],
    cpuCost: "low",
    latencySamples: 0,
    deterministic: true,
    profile: "competition",
  },
];

/**
 * 按 ID 取模块。
 *
 * @param id 模块 ID
 * @returns 模块定义
 * @throws Error 未注册
 */
export function getModule(id: string): AudioModuleDefinition {
  const module = MODULE_REGISTRY.find((entry) => entry.id === id);
  if (!module) {
    throw new Error(`未注册模块：${id}`);
  }
  return module;
}

/**
 * 按 stage 排序返回模块。
 *
 * @returns 模块列表
 */
export function getModulesByStage(): AudioModuleDefinition[] {
  return [...MODULE_REGISTRY].sort((a, b) => a.stage - b.stage);
}

/**
 * 校验注册表。
 *
 * @param schema 参数 Schema 视图
 * @returns 校验结果
 */
export function validateRegistry(schema: ParamSchemaView = { params: PARAM_SCHEMA }): RegistryValidationResult {
  const errors: string[] = [];
  const ids = new Set<string>();
  const stages = new Set<number>();
  const keys = new Set(schema.params.map((param) => param.key));
  for (const module of MODULE_REGISTRY) {
    if (ids.has(module.id)) {
      errors.push(`重复模块 ID：${module.id}`);
    }
    ids.add(module.id);
    if (!Number.isInteger(module.stage) || module.stage < 0 || module.stage > 18) {
      errors.push(`模块 ${module.id} stage 越界：${module.stage}`);
    } else if (stages.has(module.stage)) {
      errors.push(`模块 ${module.id} stage 重复：${module.stage}`);
    }
    stages.add(module.stage);
    for (const key of module.params) {
      if (!keys.has(key)) {
        errors.push(`模块 ${module.id} 引用不存在参数：${key}`);
      }
    }
    if (module.conflicts.includes(module.id)) {
      errors.push(`模块 ${module.id} 与自身冲突`);
    }
    if (module.profile !== "competition" && module.profile !== "product") {
      errors.push(`模块 ${module.id} profile 非法`);
    }
    if (!module.deterministic && module.profile === "product") {
      errors.push(`模块 ${module.id} 非确定性，不得进入产品默认链`);
    }
    if (module.cpuCost === "high" && module.latencySamples <= 0) {
      errors.push(`模块 ${module.id} CPU 成本高但未声明延迟`);
    }
  }
  for (const module of MODULE_REGISTRY) {
    for (const dependency of module.requires) {
      if (!ids.has(dependency)) {
        errors.push(`模块 ${module.id} 依赖不存在：${dependency}`);
      }
    }
  }
  for (let stage = 0; stage <= 18; stage += 1) {
    if (!stages.has(stage)) {
      errors.push(`stage ${stage} 未被覆盖`);
    }
  }
  return { ok: errors.length === 0, errors };
}
