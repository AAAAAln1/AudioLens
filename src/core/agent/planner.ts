/**
 * 计划生成（Phase 14）：按意图生成受控工具步骤。
 */
import { AGENT_DEFAULTS } from "../llm/limits";
import type { AgentIntent, AgentPlan, AgentPlanStep } from "./types";

/**
 * 构造步骤。
 *
 * @param index 序号
 * @param tool 工具
 * @param args 参数
 * @param reason 理由
 * @param requiresApproval 是否需要确认
 * @returns 步骤
 */
function step(
  index: number,
  tool: string,
  args: Record<string, unknown>,
  reason: string,
  requiresApproval = false,
): AgentPlanStep {
  return { stepId: `step-${index}`, tool, args, reason, requiresApproval };
}

/**
 * 生成计划。
 *
 * @param intent 意图
 * @param version 计划版本
 * @returns 计划
 */
export function buildPlan(intent: AgentIntent, version = 1): AgentPlan {
  const steps: AgentPlanStep[] = [
    step(1, "inspect_file", { fileId: "current" }, "读取文件元数据"),
    step(2, "measure_audio", { fileId: "current", scope: intent.scope }, "测量音频指标"),
    step(3, "diagnose_audio", { fileId: "current", scope: intent.scope }, "生成诊断报告"),
    step(4, "get_param_schema", { moduleIds: ["eq", "dynamics", "loudness"] }, "读取参数 Schema"),
    step(5, "propose_params", { diagnosis: "current", intent: intent.userText }, "把意图翻译为参数"),
  ];
  if (intent.goal === "video") {
    steps.push(
      step(6, "render_preview", { params: "proposed", scope: intent.scope }, "渲染处理后音频（临时）"),
      step(7, "evaluate_result", { artifactId: "preview", target: intent.target }, "客观评审预览"),
      step(
        8,
        "request_video_mux",
        { videoId: "current", audioId: "preview", approvalToken: "pending" },
        "请求替换视频音轨",
        true,
      ),
    );
  } else if (intent.goal === "export") {
    steps.push(
      step(6, "render_preview", { params: "proposed", scope: intent.scope }, "渲染处理后音频（临时）"),
      step(7, "evaluate_result", { artifactId: "preview", target: intent.target }, "客观评审预览"),
      step(8, "export_audio", { artifactId: "preview", format: "wav", approvalToken: "pending" }, "导出 WAV", true),
    );
  } else if (intent.goal === "explain") {
    steps.push(step(6, "explain_parameter", { paramKey: "eq.step" }, "解释参数含义"));
  } else if (intent.goal === "diagnose") {
    // 诊断计划只读取与解释，不修改音频。
  } else if (intent.goal === "compare") {
    steps.push(
      step(6, "render_preview", { params: "proposed", scope: intent.scope }, "渲染处理后音频（临时）"),
      step(7, "compare_metrics", { artifactIdA: "current", artifactIdB: "preview" }, "对比处理前后指标"),
    );
  } else {
    steps.push(
      step(6, "render_preview", { params: "proposed", scope: intent.scope }, "渲染处理后音频（临时）"),
      step(7, "evaluate_result", { artifactId: "preview", target: intent.target }, "客观评审预览"),
      step(8, "apply_params", { params: "proposed" }, "直接应用参数（可逆）"),
    );
  }
  const { maxTurns, maxToolCalls } = AGENT_DEFAULTS;
  return { goal: intent.goal, steps, maxTurns, maxToolCalls, version };
}

/**
 * 生成参数提案（确定性规则，模型不接触音频）。
 *
 * @param intent 意图
 * @param baseParams 当前参数表（键到值）
 * @returns 参数补丁
 */
export function proposeParams(
  intent: AgentIntent,
  baseParams: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const target = intent.target;
  if (target === "clarity") {
    patch["eq.step"] = Math.min(1, Number(baseParams["eq.step"] ?? 0.85) + 0.05);
    patch["eq.onlyCut"] = false;
    patch["deEsser.enabled"] = true;
    patch["deEsser.rangeDb"] = Math.max(-12, Math.min(0, Number(baseParams["deEsser.rangeDb"] ?? -4) - 1));
  } else if (target === "warmth") {
    patch["dynamics.maxBoostDb"] = Math.min(6, Number(baseParams["dynamics.maxBoostDb"] ?? 4) + 0.5);
  } else if (target === "loudness") {
    patch["loudness.targetLufs"] = -14;
    patch["loudness.normalize"] = true;
  } else if (target === "punch") {
    patch["transient.enabled"] = true;
    patch["transient.attackDb"] = 2;
  } else if (target === "width") {
    patch["stereo.enabled"] = true;
    patch["stereo.width"] = 120;
  } else if (/小声的(?:地方)?提上来|放大弱声/.test(intent.userText)) {
    // 只抬升弱声的增益上限，保留现有的整体响度与峰值目标。
    patch["dynamics.enabled"] = true;
    const boost = Number(baseParams["dynamics.maxBoostDb"] ?? 4);
    if (boost < 6) patch["dynamics.maxBoostDb"] = Math.min(6, boost + 0.5);
  } else {
    patch["dynamics.maxBoostDb"] = Math.min(6, Number(baseParams["dynamics.maxBoostDb"] ?? 4) + 0.5);
  }
  if (intent.constraints.some((constraint) => constraint.includes("不要压动态") || constraint.includes("别压动态"))) {
    patch["dynamics.enabled"] = false;
  }
  if (intent.constraints.some((constraint) => constraint.includes("不要加混响") || constraint.includes("别加混响"))) {
    patch["dereverb.enabled"] = false;
  }
  if (intent.referenceId) {
    patch["reference.enabled"] = true;
  }
  return patch;
}
