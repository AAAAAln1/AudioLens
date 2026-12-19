/**
 * 参数分组：L1 快捷旋钮、模块机架、专家抽屉与简单 / 专业模式的主控键。
 *
 * 分组是确定性的：同一处理链永远得到同一组结构，便于测试锁定。
 */
import { isParamAvailable } from "../../core/params/consumers";
import { PARAM_SCHEMA, PARAM_SCHEMA_MAP } from "../../core/params/schema/index";
import type { ParamDefinition, ParamModule } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import { listChainModules } from "./module-enable";

/** L1 快捷控件的参数键和标签。 */
export const L1_CONTROLS: readonly { key: string; labelKey: string }[] = [
  { key: "loudness.targetLufs", labelKey: "parameter.l1.overallVolume" },
  { key: "loudness.targetTruePeakDbtp", labelKey: "parameter.l1.peakCeiling" },
  { key: "eq.step", labelKey: "parameter.l1.toneStrength" },
  { key: "dynamics.maxBoostDb", labelKey: "parameter.l1.dynamicBoost" },
  { key: "filter.deEssAmountDb", labelKey: "parameter.l1.deEss" },
];

/** 专家抽屉参数键（按当前处理链过滤）。 */
export const EXPERT_KEYS: readonly string[] = [
  "eq.target",
  "eq.maxBoost",
  "eq.maxCut",
  "dynamics.crossoverHz",
  "diagnosis.clippingLevel",
  "global.processingMode",
];

/** 简单模式下每个模块的主控参数键。 */
export const SIMPLE_KEYS: Readonly<Record<string, readonly string[]>> = {
  eq: ["eq.iterations", "eq.onlyCut"],
  dynamics: ["dynamics.thresholdDb", "dynamics.ratio"],
  loudness: ["loudness.normalize", "loudness.preserveInput", "loudness.lraProtection"],
  peak: ["peak.declip", "peak.dcRemoval", "peak.limiterMarginDb"],
  filter: ["filter.highPassHz", "filter.monoBelowEnabled", "filter.monoBelowHz"],
  output: ["output.bitDepth", "output.sampleRate"],
  dynamicEq: [
    "dynamicEq.bandCount",
    "dynamicEq.band1.frequencyHz",
    "dynamicEq.band2.frequencyHz",
    "dynamicEq.band3.frequencyHz",
  ],
  deEsser: ["deEsser.frequencyHz", "deEsser.rangeDb"],
  transient: ["transient.attackDb", "transient.sustainDb"],
  saturation: ["saturation.driveDb", "saturation.mix", "saturation.type"],
  stereo: ["stereo.width", "stereo.monoBelowHz", "stereo.correlationGuard"],
  denoise: ["denoise.maxReductionDb", "denoise.mode"],
  dereverb: ["dereverb.maxReductionDb"],
  sections: ["sections.clusterCount"],
  automation: ["automation.gainDb"],
};

/** L1 条目。 */
export interface L1Entry {
  /** 参数定义。 */
  readonly definition: ParamDefinition;
  /** 人话标签键。 */
  readonly labelKey: string;
}

/** 模块分组。 */
export interface ModuleGroup {
  /** 模块。 */
  readonly module: ParamModule;
  /** 该模块在机架中的全部可见参数（不含 L1 与专家抽屉）。 */
  readonly definitions: readonly ParamDefinition[];
  /** 简单模式主控键。 */
  readonly simpleKeys: readonly string[];
}

/**
 * 按层级升序、Schema 顺序排序。
 *
 * @param definitions 参数定义
 * @returns 排序后的定义
 */
function sortByTier(definitions: readonly ParamDefinition[]): ParamDefinition[] {
  return [...definitions].sort((a, b) => a.tier - b.tier);
}

/**
 * 读取指定处理链下可用的参数定义。
 *
 * @param key 参数键
 * @param chain 处理链
 * @returns 定义或 null
 */
function availableDefinition(key: string, chain: ProcessChain): ParamDefinition | null {
  const definition = PARAM_SCHEMA_MAP[key];
  if (!definition || !isParamAvailable(key, chain)) {
    return null;
  }
  return definition;
}

/**
 * 列出 L1 快捷控件。
 *
 * @param chain 处理链
 * @returns L1 条目
 */
export function listL1Entries(chain: ProcessChain): L1Entry[] {
  const entries: L1Entry[] = [];
  for (const control of L1_CONTROLS) {
    const definition = availableDefinition(control.key, chain);
    if (definition) {
      entries.push({ definition, labelKey: control.labelKey });
    }
  }
  return entries;
}

/**
 * 列出专家抽屉参数。
 *
 * @param chain 处理链
 * @returns 参数定义
 */
export function listExpertDefinitions(chain: ProcessChain): ParamDefinition[] {
  const definitions: ParamDefinition[] = [];
  for (const key of EXPERT_KEYS) {
    const definition = availableDefinition(key, chain);
    if (definition) {
      definitions.push(definition);
    }
  }
  return definitions;
}

/**
 * 列出模块机架分组。
 *
 * @param chain 处理链
 * @returns 模块分组
 */
export function listModuleGroups(chain: ProcessChain): ModuleGroup[] {
  const l1Keys = new Set(L1_CONTROLS.map((control) => control.key));
  const expertKeys = new Set(EXPERT_KEYS);
  const groups: ModuleGroup[] = [];
  for (const module of listChainModules(chain)) {
    const definitions = sortByTier(
      PARAM_SCHEMA.filter(
        (definition) =>
          definition.module === module &&
          !l1Keys.has(definition.key) &&
          !expertKeys.has(definition.key) &&
          isParamAvailable(definition.key, chain),
      ),
    );
    if (definitions.length === 0) {
      continue;
    }
    const available = new Set(definitions.map((definition) => definition.key));
    const simpleKeys = (SIMPLE_KEYS[module] ?? []).filter((key) => available.has(key));
    groups.push({ module, definitions, simpleKeys });
  }
  return groups;
}

/**
 * 判断参数键是否为简单模式主控。
 *
 * @param key 参数键
 * @returns 是否主控
 */
export function isSimpleKey(key: string): boolean {
  return Object.values(SIMPLE_KEYS).some((keys) => keys.includes(key));
}

/**
 * 统计当前处理链下不可用的参数数量（整个 Schema 口径，与来源提示一致）。
 *
 * @param chain 处理链
 * @returns 不可用数量
 */
export function countInactiveParams(chain: ProcessChain): number {
  return PARAM_SCHEMA.filter((definition) => !isParamAvailable(definition.key, chain)).length;
}
