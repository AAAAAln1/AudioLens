import { PARAM_SCHEMA_MAP } from "../params/schema/index";
import { validateValue } from "../params/validate";
import type { AgentProtocolStep } from "./protocol";
import type { AgentEvaluation } from "./types";

export const APPLY_RULES = [
  "普通增强和仅控制峰值时保护输入响度，用 lufsMin 表示下限，禁止隐式降低响度。仅用户明确指定 LUFS、交付标准或要求降低整体音量时可关闭 loudness.preserveInput。",
  'eq.maxCut、eq.maxBoost 各为长度 17 的数字数组，每项 0–12 dB，衰减也填正的幅度。filter.highPassOrder 只能是字符串 "1"、"2"、"3"、"4"。',
  "需要处理时先 apply_params，宿主自动渲染和测量。measure_audio、compare_metrics、evaluate_result、evaluate_goal 只能在处理成功后读取本轮结果。",
].join("\n");

export function isResultTool(tool: string): boolean {
  return ["measure_audio", "compare_metrics", "evaluate_result", "evaluate_goal"].includes(tool);
}

export function resultSummary(tool: string, evaluation: AgentEvaluation): string {
  if (tool === "measure_audio") {
    const metric = (value: number | undefined) =>
      value !== undefined && Number.isFinite(value) ? Math.round(value * 100) / 100 : "—";
    return `LUFS ${metric(evaluation.after["lufs"])}，真峰值 ${metric(evaluation.after["truePeakDbtp"])} dBTP`;
  }
  if (tool === "compare_metrics") {
    const metrics = evaluation.metrics.length
      ? evaluation.metrics
      : [{ metric: "lufs", before: evaluation.before["lufs"], after: evaluation.after["lufs"] }];
    return metrics
      .map(({ metric, before, after }) => `${metric} ${before?.toFixed(2) ?? "—"} → ${after?.toFixed(2) ?? "—"}`)
      .join("，");
  }
  return `${evaluation.success}（置信度 ${(evaluation.confidence * 100).toFixed(0)}%）`;
}

/** 只修正含义明确的格式错误，逐步校验以免后续同名键覆盖非法值。 */
export function preflightPlan(steps: readonly AgentProtocolStep[], available: readonly string[]) {
  const keys = new Set(available);
  const unknown: string[] = [];
  const errors: string[] = [];
  const corrected = new Set<string>();
  const patch: Record<string, unknown> = {};
  const normalized = steps.map((step) => {
    if (step.tool !== "apply_params") return step;
    const raw = step.args["params"];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`${step.stepId} 的 args.params 必须为对象`);
      return step;
    }
    const params: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      const definition = PARAM_SCHEMA_MAP[key];
      if (!keys.has(key) || !definition) {
        unknown.push(key);
        continue;
      }
      let next = value;
      if (typeof value === "number" && Number.isFinite(value)) {
        if (key === "eq.maxCut" || key === "eq.maxBoost") next = Array<number>(17).fill(value);
        if (definition.type === "enum" && definition.options?.includes(String(value))) next = String(value);
      }
      const validation = validateValue(definition, next);
      if (!validation.ok) {
        errors.push(`${key} ${validation.message}`);
        continue;
      }
      if (next !== value) corrected.add(key);
      params[key] = next;
      patch[key] = next;
    }
    return { ...step, args: { ...step.args, params } };
  });
  // 只读计划仍可查询历史结果。带写入的计划将结果工具绑定到本次执行。
  const apply = normalized.filter((step) => step.tool === "apply_params");
  const resultSteps = apply.length ? normalized.filter((step) => isResultTool(step.tool)) : [];
  const immediate = normalized.filter((step) => step.tool !== "apply_params" && !resultSteps.includes(step));
  return { patch, unknown, errors, corrected: [...corrected], immediate, apply, resultSteps };
}
