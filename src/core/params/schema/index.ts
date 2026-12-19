/**
 * 参数 Schema 聚合导出与 LLM Schema 摘要。
 */
import type { ParamDefinition, ParamModule, ParamType } from "../types";
import { ADVANCED_PARAMS } from "./advanced";
import { DIAGNOSIS_PARAMS } from "./diagnosis";
import { DYNAMICS_PARAMS } from "./dynamics";
import { EQ_PARAMS } from "./eq";
import { FILTER_PARAMS } from "./filter";
import { GLOBAL_PARAMS } from "./global";
import { LOUDNESS_PARAMS } from "./loudness";
import { OUTPUT_PARAMS } from "./output";
import { PEAK_PARAMS } from "./peak";

/** 全部模块顺序。 */
export const PARAM_MODULES: readonly ParamModule[] = [
  "eq",
  "dynamics",
  "loudness",
  "peak",
  "filter",
  "diagnosis",
  "output",
  "global",
  "dynamicEq",
  "deEsser",
  "transient",
  "saturation",
  "stereo",
  "denoise",
  "dereverb",
  "reference",
  "sections",
  "automation",
];

/** 全部参数定义。 */
export const PARAM_SCHEMA: readonly ParamDefinition[] = [
  ...EQ_PARAMS,
  ...DYNAMICS_PARAMS,
  ...LOUDNESS_PARAMS,
  ...PEAK_PARAMS,
  ...FILTER_PARAMS,
  ...DIAGNOSIS_PARAMS,
  ...OUTPUT_PARAMS,
  ...GLOBAL_PARAMS,
  ...ADVANCED_PARAMS,
];

/** 参数键到定义的映射。 */
export const PARAM_SCHEMA_MAP: Record<string, ParamDefinition> = Object.fromEntries(
  PARAM_SCHEMA.map((definition) => [definition.key, definition]),
);

/** 全部参数键（Schema 顺序）。 */
export const PARAM_KEYS: readonly string[] = PARAM_SCHEMA.map((definition) => definition.key);

/** LLM Schema 摘要中的单参数条目。 */
export interface ParamSchemaEntry {
  /** 参数键。 */
  readonly key: string;
  /** 类型。 */
  readonly type: ParamType;
  /** 下限。 */
  readonly min: number | null;
  /** 上限。 */
  readonly max: number | null;
  /** 步长。 */
  readonly step: number | null;
  /** 枚举选项。 */
  readonly options: readonly string[] | null;
  /** 默认值。 */
  readonly default: unknown;
  /** 单位。 */
  readonly unit: string;
}

/** 当前参数 Schema 版本（Phase 13 扩展后提升为 2）。 */
export const PARAM_SCHEMA_VERSION = 2 as const;

/** LLM 使用的参数 Schema 摘要。 */
export interface ParamSchemaSummary {
  /** Schema 版本。 */
  readonly schemaVersion: typeof PARAM_SCHEMA_VERSION;
  /** 参数列表。 */
  readonly params: ParamSchemaEntry[];
}

/**
 * 生成 LLM 使用的 Schema 摘要。
 *
 * @returns Schema 摘要
 */
export function buildSchemaSummary(): ParamSchemaSummary {
  return {
    schemaVersion: PARAM_SCHEMA_VERSION,
    params: PARAM_SCHEMA.map((definition) => ({
      key: definition.key,
      type: definition.type,
      min: definition.min ?? null,
      max: definition.max ?? null,
      step: definition.step ?? null,
      options: definition.options ? [...definition.options] : null,
      default: definition.default,
      unit: definition.unit,
    })),
  };
}
