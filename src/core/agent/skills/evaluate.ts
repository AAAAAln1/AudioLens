import type { AgentGoalSpec, AgentMetricDelta } from "../types";
import type { MeasurementResult } from "../../measure/types";
import { subEnergyDb } from "./music";
import { loudnessMetric } from "../loudness";

/** 真峰值按上限比较，响度区分输入下限与明确交付值。 */
export function evaluateSkill(
  goal: AgentGoalSpec,
  before: MeasurementResult,
  after: MeasurementResult,
): AgentMetricDelta[] {
  const metrics: AgentMetricDelta[] = [];
  function check(key: string, metric: string, read: (m: MeasurementResult) => number, direction: "max" | "min") {
    const target = goal.target[key];
    if (target === undefined) return;
    const a = read(after);
    const b = read(before);
    const tolerance = goal.tolerance[key] ?? 0;
    const distance = direction === "min" ? target - a : a - target;
    metrics.push({
      metric,
      before: b,
      after: a,
      delta: a - b,
      target,
      tolerance,
      passed: Number.isFinite(distance) && distance <= tolerance,
    });
  }
  const loudness = loudnessMetric(goal, before.lufs, after.lufs);
  if (loudness) metrics.push(loudness);
  check("truePeakDbtp", "truePeakDbtp", (m) => m.truePeakDbtp, "max");
  check("monoLossMax", "monoLossDb", (m) => m.stereoBand.monoLossDb, "max");
  check("sideMin", "sideMidDb", (m) => m.sideMidDb, "min");
  check("subMin", "sub20to90Db", subEnergyDb, "min");
  check("crestMin", "crestDb", (m) => m.crestDb, "min");
  check("snrMin", "snrDb", (m) => m.repair.snrDb, "min");
  check("reverbMax", "reverbRatio", (m) => m.repair.reverbRatio, "max");
  check("sibilanceMax", "sibilanceRatio", (m) => m.repair.sibilanceRatio, "max");
  check("harshMax", "harshDb", (m) => m.harshDb, "max");
  return metrics;
}
