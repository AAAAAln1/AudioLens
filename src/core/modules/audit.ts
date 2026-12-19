/**
 * 模块注册表审计（Phase 16）：阶段覆盖、参数引用、Profile 与确定性。
 */
import { PARAM_SCHEMA } from "../params/schema/index";
import { MODULE_REGISTRY, REGISTRY_VERSION, validateRegistry } from "./registry";
import type { AudioModuleDefinition } from "./types";

/** 审计条目。 */
export interface ModuleAuditEntry {
  /** 模块 ID。 */
  readonly moduleId: string;
  /** 阶段。 */
  readonly stage: number;
  /** 参数数量。 */
  readonly paramCount: number;
  /** Profile。 */
  readonly profile: string;
  /** 问题。 */
  readonly issues: readonly string[];
}

/** 审计结果。 */
export interface ModuleAuditResult {
  /** 是否通过。 */
  readonly ok: boolean;
  /** 注册表版本。 */
  readonly registryVersion: number;
  /** 条目。 */
  readonly entries: readonly ModuleAuditEntry[];
  /** 全局错误。 */
  readonly errors: readonly string[];
}

/**
 * 审计模块注册表。
 *
 * @param registry 模块列表
 * @param schemaKeys 参数键集合
 * @returns 审计结果
 */
export function auditModuleRegistry(
  registry: readonly AudioModuleDefinition[] = MODULE_REGISTRY,
  schemaKeys: ReadonlySet<string> = new Set(PARAM_SCHEMA.map((definition) => definition.key)),
): ModuleAuditResult {
  const errors: string[] = [];
  const validation = validateRegistry();
  if (!validation.ok) {
    errors.push(...validation.errors);
  }
  const entries: ModuleAuditEntry[] = [];
  const ids = new Set<string>();
  for (const module of registry) {
    const issues: string[] = [];
    if (ids.has(module.id)) {
      issues.push("重复 ID");
    }
    ids.add(module.id);
    for (const key of module.params) {
      if (!schemaKeys.has(key)) {
        issues.push(`参数不存在：${key}`);
      }
    }
    if (!module.deterministic) {
      issues.push("非确定性模块不得进入产品默认链");
    }
    if (module.cpuCost === "high" && module.latencySamples <= 0) {
      issues.push("高 CPU 模块未声明延迟");
    }
    if (issues.length > 0) {
      errors.push(`${module.id}：${issues.join("；")}`);
    }
    entries.push({
      moduleId: module.id,
      stage: module.stage,
      paramCount: module.params.length,
      profile: module.profile,
      issues,
    });
  }
  const stages = new Set(registry.map((module) => module.stage));
  for (let stage = 0; stage <= 18; stage += 1) {
    if (!stages.has(stage)) {
      errors.push(`阶段未覆盖：${stage}`);
    }
  }
  return { ok: errors.length === 0, registryVersion: REGISTRY_VERSION, entries, errors };
}
