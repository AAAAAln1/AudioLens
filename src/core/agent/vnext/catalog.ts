/**
 * vNext 工具目录：由本地按会话与权限生成可用工具，模型不能声明权限或并行度。
 *
 * 每个工具只有 `read / preview / handoff` 三种调度属性；参数校验与业务执行分离，
 * 这里只校验输入契约（字段、类型、数量与基本范围），事实与权限由宿主执行端核对。
 */

/** 工具调度属性。 */
export type ToolScheduling = "read" | "preview" | "handoff";

/** 会话作用域。 */
export type ToolScope = "studio" | "live" | "consult";

/** 目录条目。 */
export interface VnextToolSpec {
  /** 工具名。 */
  readonly name: string;
  /** 调度属性。 */
  readonly scheduling: ToolScheduling;
  /** 所属作用域。 */
  readonly scope: ToolScope;
  /** 中文说明。 */
  readonly description: string;
  /** 最短签名（写入提示词）。 */
  readonly signature: string;
}

/** 目录：顺序即提示词中的展示顺序。 */
export const VNEXT_TOOLS: readonly VnextToolSpec[] = [
  {
    name: "inspect_file",
    scheduling: "read",
    scope: "studio",
    description: "读取当前音频元信息",
    signature: "inspect_file({})",
  },
  {
    name: "diagnose_audio",
    scheduling: "read",
    scope: "studio",
    description: "读取指定范围诊断",
    signature: "diagnose_audio({scope})",
  },
  {
    name: "measure_audio",
    scheduling: "read",
    scope: "studio",
    description: "读取指定范围测量指标",
    signature: "measure_audio({scope,fields?})",
  },
  {
    name: "get_param_schema",
    scheduling: "read",
    scope: "studio",
    description: "查询参数类型、范围、步长与当前值",
    signature: "get_param_schema({keys?|moduleIds?})",
  },
  {
    name: "explain_parameter",
    scheduling: "read",
    scope: "studio",
    description: "解释单个参数",
    signature: "explain_parameter({paramKey})",
  },
  {
    name: "propose_params",
    scheduling: "read",
    scope: "studio",
    description: "调用本机技能获得候选配方",
    signature: "propose_params({skillId,scope,intensity?})",
  },
  {
    name: "render_preview",
    scheduling: "preview",
    scope: "studio",
    description: "在片段上试算或准备试听",
    signature: "render_preview({variants,present})",
  },
  {
    name: "compare_metrics",
    scheduling: "read",
    scope: "studio",
    description: "比较相同范围的有效引用",
    signature: "compare_metrics({left,right,fields?})",
  },
  {
    name: "evaluate_result",
    scheduling: "read",
    scope: "studio",
    description: "读取引用指标与客观评估",
    signature: "evaluate_result({ref})",
  },
  {
    name: "evaluate_goal",
    scheduling: "read",
    scope: "studio",
    description: "按目标核对引用",
    signature: "evaluate_goal({ref})",
  },
  {
    name: "rollback_params",
    scheduling: "handoff",
    scope: "studio",
    description: "申请撤销上一次全曲应用",
    signature: "rollback_params({transactionId})",
  },
  {
    name: "export_audio",
    scheduling: "handoff",
    scope: "studio",
    description: "申请导出已发布结果",
    signature: "export_audio({})",
  },
  {
    name: "propose_live",
    scheduling: "handoff",
    scope: "live",
    description: "提交实时试调提案",
    signature: "propose_live({variants})",
  },
];

/** 失败结果：字段与协议一致。 */
export interface ToolFailure {
  readonly ok: false;
  readonly code: string;
  readonly field?: string;
  readonly allowed?: unknown;
  readonly retryable?: boolean;
}

/** 输入校验结果。 */
export type ToolInputResult = { readonly ok: true; readonly args: Readonly<Record<string, unknown>> } | ToolFailure;

/** 允许的强度枚举。 */
export const SKILL_INTENSITIES = ["light", "standard", "strong"] as const;

/** 允许的模型字段筛选。 */
const MEASURE_FIELDS = [
  "lufs",
  "lra",
  "truePeakDbtp",
  "peakDb",
  "rmsDb",
  "crestDb",
  "mudDb",
  "harshDb",
  "hfCutoffHz",
  "correlation",
  "sideMidDb",
  "snrDb",
  "noiseFloorDb",
  "reverbRatio",
  "sibilanceRatio",
  "clippingCount",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: string, field?: string, allowed?: unknown, retryable?: boolean): ToolFailure {
  return {
    ok: false,
    code,
    ...(field !== undefined ? { field } : {}),
    ...(allowed !== undefined ? { allowed } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  };
}

function rejectUnknownKeys(args: Record<string, unknown>, allowed: readonly string[]): ToolFailure | null {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      return fail("INVALID_ARGS", key, allowed);
    }
  }
  return null;
}

function stringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim().length > 0);
}

function optionalStringArray(args: Record<string, unknown>, key: string): ToolFailure | null {
  if (args[key] === undefined) return null;
  return stringArray(args[key]) && (args[key] as readonly string[]).length <= 64
    ? null
    : fail("INVALID_ARGS", key, "non-empty string[]");
}

function validateScopeString(value: unknown, field: string): ToolFailure | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 64
    ? null
    : fail("INVALID_ARGS", field, "scope string");
}

function validateStudio(name: string, args: Record<string, unknown>): ToolInputResult {
  if (name === "inspect_file") {
    return rejectUnknownKeys(args, []) ?? { ok: true, args };
  }
  if (name === "diagnose_audio") {
    return (
      rejectUnknownKeys(args, ["scope"]) ??
      validateScopeString(args["scope"], "scope") ?? { ok: true, args: { scope: (args["scope"] as string).trim() } }
    );
  }
  if (name === "measure_audio") {
    const rejected = rejectUnknownKeys(args, ["scope", "fields"]);
    if (rejected) return rejected;
    const scope = validateScopeString(args["scope"], "scope");
    if (scope) return scope;
    const fields = optionalStringArray(args, "fields");
    if (fields) return fields;
    if (args["fields"] !== undefined) {
      for (const field of args["fields"] as readonly string[]) {
        if (!(MEASURE_FIELDS as readonly string[]).includes(field)) {
          return fail("INVALID_ARGS", "fields", MEASURE_FIELDS);
        }
      }
    }
    return { ok: true, args };
  }
  if (name === "get_param_schema") {
    const rejected = rejectUnknownKeys(args, ["keys", "moduleIds"]);
    if (rejected) return rejected;
    if (args["keys"] === undefined && args["moduleIds"] === undefined) return { ok: true, args: {} };
    return optionalStringArray(args, "keys") ?? optionalStringArray(args, "moduleIds") ?? { ok: true, args };
  }
  if (name === "explain_parameter") {
    const rejected = rejectUnknownKeys(args, ["paramKey"]);
    if (rejected) return rejected;
    return typeof args["paramKey"] === "string" && args["paramKey"].trim().length > 0
      ? { ok: true, args }
      : fail("INVALID_ARGS", "paramKey", "paramKey string");
  }
  if (name === "propose_params") {
    const rejected = rejectUnknownKeys(args, ["skillId", "scope", "intensity"]);
    if (rejected) return rejected;
    if (typeof args["skillId"] !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(args["skillId"])) {
      return fail("INVALID_ARGS", "skillId", "skill id");
    }
    const scope = validateScopeString(args["scope"], "scope");
    if (scope) return scope;
    if (
      args["intensity"] !== undefined &&
      !(SKILL_INTENSITIES as readonly string[]).includes(String(args["intensity"]))
    ) {
      return fail("INVALID_ARGS", "intensity", SKILL_INTENSITIES);
    }
    return { ok: true, args };
  }
  if (name === "render_preview") {
    const rejected = rejectUnknownKeys(args, ["variants", "present"]);
    if (rejected) return rejected;
    if (typeof args["present"] !== "boolean") return fail("INVALID_ARGS", "present", "boolean");
    const variants = args["variants"];
    if (!Array.isArray(variants) || variants.length < 1 || variants.length > 2) {
      return fail("INVALID_ARGS", "variants", "1–2 variants");
    }
    for (const [index, variant] of variants.entries()) {
      if (!isRecord(variant)) return fail("INVALID_ARGS", `variants[${index}]`, "variant object");
      const extra = rejectUnknownKeys(variant, ["ref", "params"]);
      if (extra) return fail("INVALID_ARGS", `variants[${index}].${extra.field ?? ""}`, ["ref", "params"]);
      if (variant["ref"] === undefined && variant["params"] === undefined) {
        return fail("INVALID_ARGS", `variants[${index}]`, "{params} or {ref,params?}");
      }
      if (variant["ref"] !== undefined && (typeof variant["ref"] !== "string" || variant["ref"].trim().length === 0)) {
        return fail("INVALID_ARGS", `variants[${index}].ref`, "ref string");
      }
      if (variant["params"] !== undefined && !isRecord(variant["params"])) {
        return fail("INVALID_ARGS", `variants[${index}].params`, "params object");
      }
    }
    return { ok: true, args };
  }
  if (name === "compare_metrics") {
    const rejected = rejectUnknownKeys(args, ["left", "right", "fields"]);
    if (rejected) return rejected;
    for (const key of ["left", "right"] as const) {
      if (typeof args[key] !== "string" || (args[key] as string).trim().length === 0) {
        return fail("INVALID_ARGS", key, "ref string");
      }
    }
    return optionalStringArray(args, "fields") ?? { ok: true, args };
  }
  if (name === "evaluate_result" || name === "evaluate_goal") {
    const rejected = rejectUnknownKeys(args, ["ref"]);
    if (rejected) return rejected;
    return typeof args["ref"] === "string" && args["ref"].trim().length > 0
      ? { ok: true, args }
      : fail("INVALID_ARGS", "ref", "ref string");
  }
  if (name === "rollback_params") {
    const rejected = rejectUnknownKeys(args, ["transactionId"]);
    if (rejected) return rejected;
    return typeof args["transactionId"] === "string" && args["transactionId"].trim().length > 0
      ? { ok: true, args }
      : fail("INVALID_ARGS", "transactionId", "transaction id");
  }
  if (name === "export_audio") {
    return rejectUnknownKeys(args, []) ?? { ok: true, args };
  }
  return fail("UNKNOWN_TOOL", "tool", undefined, false);
}

function validateLive(name: string, args: Record<string, unknown>): ToolInputResult {
  if (name !== "propose_live") return fail("UNKNOWN_TOOL", "tool", undefined, false);
  const rejected = rejectUnknownKeys(args, ["variants"]);
  if (rejected) return rejected;
  const variants = args["variants"];
  if (!Array.isArray(variants) || variants.length < 1 || variants.length > 2) {
    return fail("INVALID_ARGS", "variants", "1–2 variants");
  }
  for (const [index, variant] of variants.entries()) {
    if (!isRecord(variant)) return fail("INVALID_ARGS", `variants[${index}]`, "variant object");
    const extra = rejectUnknownKeys(variant, ["param", "deltaDb"]);
    if (extra) return fail("INVALID_ARGS", `variants[${index}].${extra.field ?? ""}`, ["param", "deltaDb"]);
    if (typeof variant["param"] !== "string" || variant["param"].trim().length === 0) {
      return fail("INVALID_ARGS", `variants[${index}].param`, "param name");
    }
    const delta = variant["deltaDb"];
    if (
      typeof delta !== "number" ||
      !Number.isFinite(delta) ||
      delta === 0 ||
      Math.abs(delta) > 3 ||
      !Number.isInteger(delta * 10)
    ) {
      return fail("INVALID_STEP", `variants[${index}].deltaDb`, { min: -3, max: 3, step: 0.1, nonZero: true });
    }
  }
  return { ok: true, args };
}

/**
 * 校验工具输入契约。
 *
 * @param name 工具名
 * @param args 模型提供的实参
 * @param scope 会话作用域
 * @returns 规范化实参或结构化失败
 */
export function validateToolInput(
  name: string,
  args: Readonly<Record<string, unknown>>,
  scope: ToolScope,
): ToolInputResult {
  const spec = getVnextTool(name);
  if (!spec)
    return fail(
      "UNKNOWN_TOOL",
      "tool",
      toolsForScope(scope).map((entry) => entry.name),
    );
  if (scope === "consult") return fail("READ_ONLY", "tool", [], false);
  if (scope === "live" && spec.scope !== "live") {
    return fail(
      "TOOL_NOT_ALLOWED",
      "tool",
      toolsForScope(scope).map((entry) => entry.name),
      false,
    );
  }
  if (scope === "studio" && spec.scope !== "studio") {
    return fail(
      "TOOL_NOT_ALLOWED",
      "tool",
      toolsForScope(scope).map((entry) => entry.name),
      false,
    );
  }
  const record: Record<string, unknown> = { ...args };
  return scope === "live" ? validateLive(name, record) : validateStudio(name, record);
}

/**
 * 按名称取目录条目。
 *
 * @param name 工具名
 * @returns 条目或 undefined
 */
export function getVnextTool(name: string): VnextToolSpec | undefined {
  return VNEXT_TOOLS.find((tool) => tool.name === name);
}

/**
 * 按会话作用域生成可用工具目录。
 *
 * @param scope 作用域
 * @returns 目录
 */
export function toolsForScope(scope: ToolScope): readonly VnextToolSpec[] {
  if (scope === "consult") return Object.freeze([]);
  if (scope === "live") return Object.freeze(VNEXT_TOOLS.filter((tool) => tool.scope === "live"));
  return Object.freeze(VNEXT_TOOLS.filter((tool) => tool.scope === "studio"));
}

/**
 * 判断工具的调度属性。
 *
 * @param name 工具名
 * @returns 调度属性或 null
 */
export function toolScheduling(name: string): ToolScheduling | null {
  return getVnextTool(name)?.scheduling ?? null;
}

/**
 * 生成提示词中的最短工具目录。
 *
 * @param scope 作用域
 * @returns 文本
 */
export function formatToolCatalog(scope: ToolScope): string {
  return toolsForScope(scope)
    .map((tool) => `${tool.signature}：${tool.description}`)
    .join("\n");
}
