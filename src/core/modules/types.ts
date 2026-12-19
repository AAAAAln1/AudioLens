/**
 * 模块注册表类型（Phase 13）。
 */

/** CPU 成本等级。 */
export type ModuleCpuCost = "low" | "medium" | "high";

/** Profile 归属。 */
export type ModuleProfile = "competition" | "product";

/** 音频模块定义。 */
export interface AudioModuleDefinition {
  /** 唯一 ID。 */
  readonly id: string;
  /** 名称。 */
  readonly name: string;
  /** 链路阶段 0–18。 */
  readonly stage: number;
  /** 参数键列表。 */
  readonly params: readonly string[];
  /** 依赖模块 ID。 */
  readonly requires: readonly string[];
  /** 冲突模块 ID。 */
  readonly conflicts: readonly string[];
  /** CPU 成本。 */
  readonly cpuCost: ModuleCpuCost;
  /** 延迟采样数。 */
  readonly latencySamples: number;
  /** 是否确定性。 */
  readonly deterministic: boolean;
  /** Profile 归属。 */
  readonly profile: ModuleProfile;
}

/** Schema 视图。 */
export interface ParamSchemaView {
  /** 参数列表。 */
  readonly params: readonly { readonly key: string }[];
}

/** 注册表校验结果。 */
export interface RegistryValidationResult {
  /** 是否通过。 */
  readonly ok: boolean;
  /** 错误列表。 */
  readonly errors: string[];
}
