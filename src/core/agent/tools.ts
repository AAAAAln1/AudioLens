/**
 * Agent 工具注册与 Schema 校验（Phase 14）。
 */
import type { AgentToolDefinition } from "./types";

/** 工具定义（含校验）。 */
export interface RegisteredTool extends AgentToolDefinition {
  /** 必填参数及类型。 */
  readonly required: Readonly<Record<string, "string" | "number" | "boolean" | "object">>;
}

/** 参数类型校验。 */
function typeOk(value: unknown, type: "string" | "number" | "boolean" | "object"): boolean {
  if (type === "object") {
    return typeof value === "object" && value !== null;
  }
  return typeof value === type;
}

/** 工具白名单与定义。 */
export const TOOL_DEFINITIONS: readonly RegisteredTool[] = [
  {
    name: "inspect_file",
    description: "读取文件元数据",
    modifiesAudio: false,
    requiresApproval: false,
    required: { fileId: "string" },
  },
  {
    name: "measure_audio",
    description: "测量音频",
    modifiesAudio: false,
    requiresApproval: false,
    required: { fileId: "string", scope: "string" },
  },
  {
    name: "diagnose_audio",
    description: "生成诊断",
    modifiesAudio: false,
    requiresApproval: false,
    required: { fileId: "string", scope: "string" },
  },
  {
    name: "get_param_schema",
    description: "读取参数 Schema",
    modifiesAudio: false,
    requiresApproval: false,
    required: { moduleIds: "object" },
  },
  {
    name: "propose_params",
    description: "生成参数提案",
    modifiesAudio: false,
    requiresApproval: false,
    required: { diagnosis: "string", intent: "string" },
  },
  {
    name: "render_preview",
    description: "渲染临时预览",
    modifiesAudio: true,
    requiresApproval: false,
    required: { params: "string", scope: "string" },
  },
  {
    name: "compare_metrics",
    description: "对比指标",
    modifiesAudio: false,
    requiresApproval: false,
    required: { artifactIdA: "string", artifactIdB: "string" },
  },
  {
    name: "evaluate_result",
    description: "客观评审",
    modifiesAudio: false,
    requiresApproval: false,
    required: { artifactId: "string", target: "string" },
  },
  {
    name: "evaluate_goal",
    description: "按目标判断是否达标",
    modifiesAudio: false,
    requiresApproval: false,
    required: { transactionId: "string" },
  },
  {
    name: "explain_parameter",
    description: "解释参数",
    modifiesAudio: false,
    requiresApproval: false,
    required: { paramKey: "string" },
  },
  {
    name: "apply_params",
    description: "应用参数（可逆，默认直接执行）",
    modifiesAudio: true,
    requiresApproval: false,
    required: { params: "string" },
  },
  {
    name: "rollback_params",
    description: "撤销最近一次直接执行",
    modifiesAudio: true,
    requiresApproval: false,
    required: { transactionId: "string" },
  },
  {
    name: "export_audio",
    description: "导出音频（破坏性）",
    modifiesAudio: false,
    requiresApproval: true,
    required: { artifactId: "string", format: "string", approvalToken: "string" },
  },
  {
    name: "request_video_mux",
    description: "请求视频封装（破坏性）",
    modifiesAudio: false,
    requiresApproval: true,
    required: { videoId: "string", audioId: "string", approvalToken: "string" },
  },
  {
    name: "list_workspace",
    description: "列出工作区文件",
    modifiesAudio: false,
    requiresApproval: false,
    required: { workspaceId: "string" },
  },
  {
    name: "process_file",
    description: "处理工作区文件并写输出（破坏性）",
    modifiesAudio: true,
    requiresApproval: true,
    required: { fileId: "string", outputDir: "string", approvalToken: "string" },
  },
  {
    name: "write_output",
    description: "写输出文件（破坏性）",
    modifiesAudio: false,
    requiresApproval: true,
    required: { path: "string", artifactId: "string", approvalToken: "string" },
  },
  {
    name: "probe_video",
    description: "视频探测",
    modifiesAudio: false,
    requiresApproval: false,
    required: { videoId: "string" },
  },
  {
    name: "extract_audio",
    description: "提取音轨（写临时文件，破坏性）",
    modifiesAudio: false,
    requiresApproval: true,
    required: { videoId: "string", approvalToken: "string" },
  },
  {
    name: "verify_mux",
    description: "封装验证",
    modifiesAudio: false,
    requiresApproval: false,
    required: { outputId: "string" },
  },
];

/** 工具名白名单。 */
export const TOOL_NAMES: readonly string[] = TOOL_DEFINITIONS.map((tool) => tool.name);

/**
 * 按名称取工具。
 *
 * @param name 工具名
 * @returns 工具定义或 null
 */
export function getTool(name: string): RegisteredTool | null {
  return TOOL_DEFINITIONS.find((tool) => tool.name === name) ?? null;
}

/**
 * 校验工具调用。
 *
 * @param name 工具名
 * @param args 参数
 * @returns 错误列表（空数组为通过）
 */
export function validateToolCall(name: string, args: Readonly<Record<string, unknown>>): string[] {
  const tool = getTool(name);
  if (!tool) {
    return [`工具不在白名单：${name}`];
  }
  const errors: string[] = [];
  for (const [key, type] of Object.entries(tool.required)) {
    if (!(key in args)) {
      errors.push(`缺少参数：${key}`);
      continue;
    }
    if (!typeOk(args[key], type)) {
      errors.push(`参数类型错误：${key}（需要 ${type}）`);
    }
  }
  return errors;
}

/**
 * 生成输入摘要（禁止包含音频数据）。
 *
 * @param args 参数
 * @returns 摘要
 */
export function summarizeArgs(args: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (key === "approvalToken") {
      parts.push(`${key}=***`);
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text = String(value);
      parts.push(`${key}=${text.length > 40 ? `${text.slice(0, 40)}…` : text}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}=[${value.length}]`);
    } else {
      parts.push(`${key}={}`);
    }
  }
  return parts.join(", ");
}
