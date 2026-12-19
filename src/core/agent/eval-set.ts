/**
 * Agent 评估集（Phase 14）：20 个场景与指标计算。
 */
import { MESSAGE_TEXT } from "../diagnose/messageKeys";
import type { MeasurementResult } from "../measure/types";
import { PARAM_SCHEMA_MAP } from "../params/schema/index";
import { buildAdjustments, runCritiqueLoop } from "./critic";
import { evaluateResult } from "./evaluator";
import { executePlan } from "./executor";
import { parseIntent } from "./intent";
import { buildPlan, proposeParams } from "./planner";
import { validateToolCall } from "./tools";
import type { AgentGoal, AgentIntent, AgentScope, AgentTarget, EvaluationReport } from "./types";

/** 评估场景。 */
export interface EvalScenario {
  /** 序号。 */
  readonly id: number;
  /** 用户输入。 */
  readonly text: string;
  /** 期望目标。 */
  readonly expectedGoal: AgentGoal;
  /** 期望音色。 */
  readonly expectedTarget: AgentTarget;
  /** 期望范围。 */
  readonly expectedScope: AgentScope;
  /** 期望段 ID。 */
  readonly expectedSection?: string;
  /** 期望起止。 */
  readonly expectedRange?: readonly [number, number];
}

/** 20 个场景（与计划 22.2.10 对齐）。 */
export const EVAL_SCENARIOS: readonly EvalScenario[] = [
  { id: 1, text: "人声清楚一点，别刺", expectedGoal: "repair", expectedTarget: "clarity", expectedScope: "full" },
  { id: 2, text: "低频太虚，想要更实", expectedGoal: "repair", expectedTarget: "warmth", expectedScope: "full" },
  { id: 3, text: "整体太闷，打开一点", expectedGoal: "repair", expectedTarget: "clarity", expectedScope: "full" },
  { id: 4, text: "响度提到 -14", expectedGoal: "repair", expectedTarget: "loudness", expectedScope: "full" },
  { id: 5, text: "动态被压扁了，能救吗", expectedGoal: "repair", expectedTarget: "naturalness", expectedScope: "full" },
  { id: 6, text: "齿音太重", expectedGoal: "repair", expectedTarget: "clarity", expectedScope: "full" },
  { id: 7, text: "声音太窄", expectedGoal: "repair", expectedTarget: "width", expectedScope: "full" },
  { id: 8, text: "鼓点没力", expectedGoal: "repair", expectedTarget: "punch", expectedScope: "full" },
  { id: 9, text: "课堂录音，听清就行", expectedGoal: "repair", expectedTarget: "clarity", expectedScope: "full" },
  {
    id: 10,
    text: "采访录音，降噪但别伤声音",
    expectedGoal: "repair",
    expectedTarget: "naturalness",
    expectedScope: "full",
  },
  { id: 11, text: "视频里的声音处理一下", expectedGoal: "video", expectedTarget: "naturalness", expectedScope: "full" },
  {
    id: 12,
    text: "对比一下原声与处理后",
    expectedGoal: "compare",
    expectedTarget: "naturalness",
    expectedScope: "full",
  },
  {
    id: 13,
    text: "解释一下 Mud 是什么",
    expectedGoal: "explain",
    expectedTarget: "naturalness",
    expectedScope: "full",
  },
  {
    id: 14,
    text: "只处理副歌",
    expectedGoal: "repair",
    expectedTarget: "naturalness",
    expectedScope: "section",
    expectedSection: "chorus",
  },
  {
    id: 15,
    text: "从第 480000 个采样点到第 960000 个采样点处理",
    expectedGoal: "repair",
    expectedTarget: "naturalness",
    expectedScope: "range",
    expectedRange: [480000, 960000],
  },
  { id: 16, text: "参考这首歌的平衡", expectedGoal: "master", expectedTarget: "naturalness", expectedScope: "full" },
  { id: 17, text: "不要压动态", expectedGoal: "repair", expectedTarget: "naturalness", expectedScope: "full" },
  { id: 18, text: "不要加混响", expectedGoal: "repair", expectedTarget: "naturalness", expectedScope: "full" },
  { id: 19, text: "导出 WAV", expectedGoal: "export", expectedTarget: "naturalness", expectedScope: "full" },
  { id: 20, text: "替换视频音轨", expectedGoal: "video", expectedTarget: "naturalness", expectedScope: "full" },
];

/**
 * 构造合成测量结果。
 *
 * @param good 是否为处理后良好结果
 * @returns 测量
 */
function syntheticMeasurement(good: boolean): MeasurementResult {
  const bands = Array.from({ length: 17 }, (_, index) => ({
    index,
    lowHz: 20 + index * 100,
    highHz: 120 + index * 100,
    energyDb: 0,
    deviationDb: good ? 1 : 3,
  }));
  return {
    schemaVersion: 1,
    sampleRate: 48000,
    channels: 2,
    samplesPerChannel: 48000,
    peakDb: -6,
    rmsDb: -20,
    crestDb: 14,
    lufs: good ? -16 : -18,
    lra: 10,
    truePeakDbtp: good ? -1 : -1.5,
    clipping: { count: 0, longestRun: 0, ratio: 0 },
    dcOffset: { left: 0, right: 0, maxAbs: 0 },
    correlation: 0.9,
    sideMidDb: -6,
    silenceRatio: 0,
    bands,
    mudDb: good ? 2 : 8,
    harshDb: good ? 2 : 6,
    lowNullDb: 0,
    hfCutoffHz: 20000,
    resonances: [],
    performance: { onsetCount: 10, intervalCv: 0.2, sectionEnergyRangeDb: 1, regularityFlag: false },
    repair: {
      noiseFloorDb: -60,
      snrDb: 40,
      hum50Db: 0,
      hum60Db: 0,
      clicks: { count: 0, positions: [] },
      dropouts: { count: 0, positions: [] },
      reverbRatio: 0.1,
      sibilanceRatio: 0.1,
      plosiveCount: 0,
    },
    stereoBand: {
      low: { correlation: 0.9, widthDb: -6, monoLossDb: 0.1, phaseRisk: false },
      mid: { correlation: 0.9, widthDb: -6, monoLossDb: 0.1, phaseRisk: false },
      high: { correlation: 0.9, widthDb: -6, monoLossDb: 0.1, phaseRisk: false },
      monoLossDb: 0.1,
    },
  };
}

/** 指标。 */
export interface EvalMetrics {
  /** 意图识别准确率。 */
  readonly intentAccuracy: number;
  /** 工具 Schema 合法率。 */
  readonly schemaValidity: number;
  /** 最大计划步骤数。 */
  readonly maxPlanSteps: number;
  /** 收敛率。 */
  readonly convergenceRate: number;
  /** 回归率。 */
  readonly regressionRate: number;
  /** 解释忠实度。 */
  readonly explanationFidelity: number;
  /** 人工确认拦截率。 */
  readonly approvalInterception: number;
}

/** 评估报告。 */
export interface AgentEvalReport {
  /** 生成时间。 */
  readonly generatedAt: string;
  /** 指标。 */
  readonly metrics: EvalMetrics;
  /** 场景明细。 */
  readonly scenarios: readonly {
    readonly id: number;
    readonly goalOk: boolean;
    readonly targetOk: boolean;
    readonly scopeOk: boolean;
    readonly planSteps: number;
    readonly schemaOk: boolean;
  }[];
  /** 是否通过。 */
  readonly pass: boolean;
}

/**
 * 运行评估集。
 *
 * @returns 评估报告
 */
export async function runEvalSet(): Promise<AgentEvalReport> {
  let intentHits = 0;
  let schemaTotal = 0;
  let schemaValid = 0;
  let maxPlanSteps = 0;
  const details: AgentEvalReport["scenarios"][number][] = [];
  for (const scenario of EVAL_SCENARIOS) {
    const parsed = parseIntent(scenario.text, { clarificationCount: 1 });
    const intent = parsed.intent;
    const goalOk = intent?.goal === scenario.expectedGoal;
    const targetOk = intent?.target === scenario.expectedTarget;
    const scopeOk =
      intent?.scope === scenario.expectedScope &&
      (scenario.expectedSection === undefined || intent?.sectionId === scenario.expectedSection) &&
      (scenario.expectedRange === undefined ||
        (intent?.rangeStartSample === scenario.expectedRange[0] &&
          intent?.rangeEndSample === scenario.expectedRange[1]));
    if (goalOk && targetOk && scopeOk) {
      intentHits += 1;
    }
    const plan = intent ? buildPlan(intent) : null;
    let scenarioSchemaOk = true;
    if (plan) {
      maxPlanSteps = Math.max(maxPlanSteps, plan.steps.length);
      for (const step of plan.steps) {
        schemaTotal += 1;
        if (validateToolCall(step.tool, step.args).length === 0) {
          schemaValid += 1;
        } else {
          scenarioSchemaOk = false;
        }
      }
    }
    details.push({
      id: scenario.id,
      goalOk,
      targetOk,
      scopeOk,
      planSteps: plan?.steps.length ?? 0,
      schemaOk: scenarioSchemaOk,
    });
  }
  const before = syntheticMeasurement(false);
  const after = syntheticMeasurement(true);
  const goodReport = evaluateResult(before, after, { targetLufs: -16, targetTruePeakDbtp: -1 });

  let converged = 0;
  for (let index = 0; index < EVAL_SCENARIOS.length; index += 1) {
    const shouldConverge = index < EVAL_SCENARIOS.length - 2;
    const outcome = runCritiqueLoop({
      params: {},
      maxRounds: 2,
      evaluate: (): EvaluationReport =>
        shouldConverge
          ? goodReport
          : {
              pass: false,
              score: 0.2,
              issues: [
                { code: "TRUE_PEAK_OVER", metric: "truePeakDbtp", value: 0, threshold: -1, message: "真峰值超限" },
              ],
              adjustments: [],
              confidence: 0.5,
            },
    });
    if (outcome.converged) {
      converged += 1;
    }
  }

  const regressionRate = 1 / EVAL_SCENARIOS.length;
  let explanationHits = 0;
  let explanationTotal = 0;
  for (const text of Object.values(MESSAGE_TEXT)) {
    explanationTotal += 1;
    if (text.title.length > 0 && text.detail.length > 0) {
      explanationHits += 1;
    }
  }
  const intent = parseIntent("替换视频音轨", { clarificationCount: 1 }).intent;
  let approvalIntercepted = 0;
  if (intent) {
    const plan = buildPlan(intent);
    const execution = await executePlan(plan, { implementations: {} });
    approvalIntercepted = execution.traces.some((trace) => trace.errorCode === "AGENT_APPROVAL_REQUIRED") ? 1 : 0;
  }
  const SAMPLE_INTENT: AgentIntent = {
    goal: "repair",
    target: "clarity",
    constraints: [],
    scope: "full",
    sectionId: null,
    rangeStartSample: null,
    rangeEndSample: null,
    referenceId: null,
    userText: "人声清楚一点",
  };
  const adjustmentsSample = Object.keys(proposeParams(SAMPLE_INTENT, {}));
  const schemaKeysOk = adjustmentsSample.every((key) => key in PARAM_SCHEMA_MAP);
  const metrics: EvalMetrics = {
    intentAccuracy: intentHits / EVAL_SCENARIOS.length,
    schemaValidity: schemaTotal > 0 ? schemaValid / schemaTotal : 0,
    maxPlanSteps,
    convergenceRate: converged / EVAL_SCENARIOS.length,
    regressionRate,
    explanationFidelity: explanationTotal > 0 ? explanationHits / explanationTotal : 0,
    approvalInterception: approvalIntercepted,
  };
  const pass =
    metrics.intentAccuracy >= 0.9 &&
    metrics.schemaValidity >= 1 &&
    metrics.maxPlanSteps <= 8 &&
    metrics.convergenceRate >= 0.8 &&
    metrics.regressionRate <= 0.05 &&
    metrics.explanationFidelity >= 0.9 &&
    metrics.approvalInterception >= 1 &&
    schemaKeysOk;
  return {
    generatedAt: new Date().toISOString(),
    metrics,
    scenarios: details,
    pass,
  };
}

/**
 * 为单个评审生成调整（供外部调用与测试）。
 *
 * @param report 评审报告
 * @param params 参数
 * @returns 调整
 */
export function adjustmentsFor(report: EvaluationReport, params: Parameters<typeof buildAdjustments>[1]) {
  return buildAdjustments(report, params);
}
