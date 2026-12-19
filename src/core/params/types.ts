/**
 * 参数体系类型：定义、状态、来源、校验结果、Preset。
 */

/** 参数模块。 */
export type ParamModule =
  | "eq"
  | "dynamics"
  | "loudness"
  | "peak"
  | "filter"
  | "diagnosis"
  | "output"
  | "global"
  | "dynamicEq"
  | "deEsser"
  | "transient"
  | "saturation"
  | "stereo"
  | "denoise"
  | "dereverb"
  | "reference"
  | "sections"
  | "automation";

/** 参数类型。 */
export type ParamType = "number" | "boolean" | "enum" | "array17" | "string";

/** 参数定义。 */
export interface ParamDefinition<T = unknown> {
  /** 参数键，格式 `module.name`。 */
  readonly key: string;
  /** 模块。 */
  readonly module: ParamModule;
  /** 中文标签。 */
  readonly label: string;
  /** 类型。 */
  readonly type: ParamType;
  /** 数值下限。 */
  readonly min?: number;
  /** 数值上限。 */
  readonly max?: number;
  /** 数值步长。 */
  readonly step?: number;
  /** 枚举选项。 */
  readonly options?: readonly string[];
  /** 默认值。 */
  readonly default: T;
  /** 单位。 */
  readonly unit: string;
  /** 层级：1 基础、2 进阶、3 专家。 */
  readonly tier: 1 | 2 | 3;
  /** 提示。 */
  readonly hint: string;
  /** 影响说明。 */
  readonly impact: string;
}

/** 参数来源。 */
export type ParamSource = "default" | "derived" | "model" | "user";

/** 单个参数值。 */
export interface ParamValue<T = unknown> {
  /** 当前值。 */
  readonly value: T;
  /** 来源。 */
  readonly source: ParamSource;
  /** 来源理由；无理由时为 null。 */
  readonly reason: string | null;
}

/** 参数状态。 */
export type ParamState = Record<string, ParamValue>;

/** 校验通过。 */
export interface ValidationOk {
  /** 通过标记。 */
  readonly ok: true;
}

/** 校验失败。 */
export interface ValidationFailure {
  /** 失败标记。 */
  readonly ok: false;
  /** 错误码。 */
  readonly code: string;
  /** 错误说明。 */
  readonly message: string;
}

/** 校验结果。 */
export type ValidationResult = ValidationOk | ValidationFailure;

/** Preset Schema v1。 */
export interface PresetV1 {
  /** Schema 版本。 */
  readonly schemaVersion: 1;
  /** 名称。 */
  readonly name: string;
  /** 备注。 */
  readonly note: string;
  /** 创建者。 */
  readonly createdBy: "default" | "user" | "model";
  /** 参数表。 */
  readonly params: Record<string, ParamValue>;
}

/** Preset 导入结果。 */
export interface PresetImportResult {
  /** 导入后的 Preset。 */
  readonly preset: PresetV1;
  /** 用默认值补齐的键。 */
  readonly filledKeys: string[];
}

/** Preset 差异项。 */
export interface PresetDiffEntry {
  /** 参数键。 */
  readonly key: string;
  /** 变更前。 */
  readonly before: ParamValue;
  /** 变更后。 */
  readonly after: ParamValue;
}
