import { loudnessMetric } from "../../core/agent/loudness";
import { metricSummary, type MetricSummary } from "../../core/agent/vnext/candidates";
import type { ToolInvokeOutcome } from "../../core/agent/vnext/dispatch";
import { availableParamKeys, linkedSwitch, unknownParam } from "../../core/agent/vnext/param-merge";
import { diagnose } from "../../core/diagnose/index";
import { isParamAvailable } from "../../core/params/consumers";
import { PARAM_MODULES, PARAM_SCHEMA_MAP } from "../../core/params/schema/index";
import type { ClipSnapshot } from "../studio-preview";
import type { CandidateMeta, StudioToolHost } from "./studio-tools";
function filterMetric(summary: MetricSummary, fields?: readonly string[]): Record<string, number> {
  const record = summary as unknown as Record<string, number>;
  if (!fields || fields.length === 0) return { ...record };
  const output: Record<string, number> = {};
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "number" && Number.isFinite(value)) output[field] = value;
  }
  return output;
}

export function fail(code: string, field?: string, allowed?: unknown, retryable = true): ToolInvokeOutcome {
  return {
    ok: false,
    code,
    ...(field !== undefined ? { field } : {}),
    ...(allowed !== undefined ? { allowed } : {}),
    retryable,
  };
}

export async function readStudio(
  host: StudioToolHost,
  name: string,
  args: Readonly<Record<string, unknown>>,
  requireClip: () => Promise<{ clip: ClipSnapshot } | { error: ToolInvokeOutcome }>,
  resolveRef: (ref: string) => CandidateMeta | null,
): Promise<ToolInvokeOutcome> {
  const preview = host.preview;
  if (name === "get_param_schema") {
    const keys = args["keys"] as string[] | undefined;
    const moduleIds = args["moduleIds"] as string[] | undefined;
    const base = host.getBaseParams();
    const chain = host.getChain();
    const describeKey = (key: string) => {
      const definition = PARAM_SCHEMA_MAP[key];
      if (!definition || !Object.hasOwn(PARAM_SCHEMA_MAP, key)) return null;
      return {
        key,
        module: definition.module,
        label: definition.label,
        type: definition.type,
        unit: definition.unit,
        min: definition.min ?? null,
        max: definition.max ?? null,
        step: definition.step ?? null,
        options: definition.options ? [...definition.options] : null,
        current: base[key]?.value ?? definition.default,
        available: isParamAvailable(key, chain),
        writable: isParamAvailable(key, chain) && !host.getLocks().keys[key],
        linkedSwitch: linkedSwitch(key),
      };
    };
    if (keys && keys.length > 0) {
      const details = [];
      for (const key of keys) {
        const detail = describeKey(key);
        if (!detail) return unknownParam(key, chain);
        details.push(detail);
      }
      return { ok: true, data: { keys: details } };
    }
    const available = availableParamKeys(chain);
    const moduleKeys = (id: string) => available.filter((key) => PARAM_SCHEMA_MAP[key]?.module === id);
    if (moduleIds && moduleIds.length > 0) {
      const modules = moduleIds.map((moduleId) => ({ module: moduleId, keys: moduleKeys(moduleId).map(describeKey) }));
      return { ok: true, data: { modules } };
    }
    const index = PARAM_MODULES.map((moduleId) => ({
      module: moduleId,
      availableKeys: moduleKeys(moduleId).length,
    }));
    return { ok: true, data: { modules: index, note: "按 keys 或 moduleIds 查询精确类型、步长与当前值。" } };
  }
  if (name === "explain_parameter") {
    const key = args["paramKey"] as string;
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition || !Object.hasOwn(PARAM_SCHEMA_MAP, key)) return unknownParam(key, host.getChain());
    const base = host.getBaseParams();
    return {
      ok: true,
      data: {
        key,
        label: definition.label,
        hint: definition.hint,
        impact: definition.impact,
        type: definition.type,
        unit: definition.unit,
        min: definition.min ?? null,
        max: definition.max ?? null,
        step: definition.step ?? null,
        options: definition.options ? [...definition.options] : null,
        current: base[key]?.value ?? definition.default,
        available: isParamAvailable(key, host.getChain()),
      },
    };
  }
  if (name === "measure_audio") {
    const scope = args["scope"] as string;
    const fields = args["fields"] as string[] | undefined;
    if (scope === "source") {
      const measurement = host.getMeasurement();
      if (!measurement) return fail("MEASUREMENT_UNAVAILABLE", "scope", ["clip"], true);
      const summary = metricSummary(measurement);
      return {
        ok: true,
        scopeRef: "source",
        data: {
          scope: "source",
          metrics: filterMetric(summary, fields),
          sampleRate: measurement.sampleRate,
          channels: measurement.channels,
          samplesPerChannel: measurement.samplesPerChannel,
        },
      };
    }
    if (scope === "clip") {
      const clip = await requireClip();
      if ("error" in clip) return clip.error;
      return {
        ok: true,
        scopeRef: "clip",
        data: {
          scope: "clip",
          clipId: clip.clip.clip.clipId,
          metrics: filterMetric(clip.clip.dryMetrics, fields),
          range: { start: clip.clip.clip.start, end: clip.clip.clip.end },
          sampleRate: clip.clip.clip.sampleRate,
        },
      };
    }
    const meta = resolveRef(scope);
    const handle = meta ? (preview?.getCandidate(scope) ?? null) : null;
    if (!meta || !handle) return fail("INVALID_REF", "scope", ["source", "clip"], true);
    if (handle.summary.status !== "ready" || !handle.summary.remeasure) {
      return fail(
        handle.summary.failureCode ?? "CANDIDATE_FAILED",
        "scope",
        { message: handle.summary.failureMessage ?? "" },
        true,
      );
    }
    return {
      ok: true,
      scopeRef: scope,
      data: {
        scope,
        clipId: meta.clipId,
        metrics: filterMetric(handle.summary.remeasure.variant, fields),
        deltaFromDry: handle.summary.remeasure.delta,
        paramsFingerprint: handle.summary.paramsFingerprint,
      },
    };
  }
  if (name === "diagnose_audio") {
    const scope = args["scope"] as string;
    if (scope === "source") {
      const diagnosis = host.getDiagnosis();
      if (diagnosis) {
        return {
          ok: true,
          scopeRef: "source",
          data: {
            scope: "source",
            summaryCode: diagnosis.summaryCode,
            codes: diagnosis.findings.map((finding) => finding.code),
          },
        };
      }
      const measurement = host.getMeasurement();
      if (!measurement) return fail("DIAGNOSIS_UNAVAILABLE", "scope", ["clip"], true);
      const computed = diagnose(measurement);
      return {
        ok: true,
        scopeRef: "source",
        data: {
          scope: "source",
          summaryCode: computed.summaryCode,
          codes: computed.findings.map((finding) => finding.code),
        },
      };
    }
    if (scope === "clip") {
      const clip = await requireClip();
      if ("error" in clip) return clip.error;
      try {
        const computed = diagnose(clip.clip.measurement);
        return {
          ok: true,
          scopeRef: "clip",
          data: {
            scope: "clip",
            clipId: clip.clip.clip.clipId,
            summaryCode: computed.summaryCode,
            codes: computed.findings.map((finding) => finding.code),
            metrics: clip.clip.dryMetrics,
          },
        };
      } catch {
        return {
          ok: true,
          scopeRef: "clip",
          data: {
            scope: "clip",
            clipId: clip.clip.clip.clipId,
            summaryCode: null,
            codes: [],
            metrics: clip.clip.dryMetrics,
          },
        };
      }
    }
    const meta = resolveRef(scope);
    const handle = meta ? (preview?.getCandidate(scope) ?? null) : null;
    if (!meta || !handle) return fail("INVALID_REF", "scope", ["source", "clip"], true);
    const summary = handle.summary;
    return {
      ok: true,
      scopeRef: scope,
      data: {
        scope,
        status: summary.status,
        issues:
          summary.status === "ready" && summary.remeasure
            ? clippingIssues(summary.remeasure.variant)
            : [summary.failureCode ?? "CANDIDATE_FAILED"],
        metrics: summary.remeasure?.variant ?? null,
      },
    };
  }
  if (name === "compare_metrics") {
    const left = args["left"] as string;
    const right = args["right"] as string;
    const fields = args["fields"] as string[] | undefined;
    const resolveMetrics = async (
      ref: string,
    ): Promise<
      | { kind: "source" | "clip" | "candidate"; clipId: string | null; summary: MetricSummary }
      | { error: ToolInvokeOutcome }
    > => {
      if (ref === "source") {
        const measurement = host.getMeasurement();
        if (!measurement) return { error: fail("MEASUREMENT_UNAVAILABLE", "left", ["clip"], true) };
        return { kind: "source", clipId: null, summary: metricSummary(measurement) };
      }
      if (ref === "clip") {
        const clip = await requireClip();
        if ("error" in clip) return clip;
        return { kind: "clip", clipId: clip.clip.clip.clipId, summary: clip.clip.dryMetrics };
      }
      const meta = resolveRef(ref);
      const handle = meta ? (preview?.getCandidate(ref) ?? null) : null;
      if (!meta || !handle)
        return { error: fail("INVALID_REF", ref === left ? "left" : "right", ["clip", "source"], true) };
      if (handle.summary.status !== "ready" || !handle.summary.remeasure) {
        return {
          error: fail(
            handle.summary.failureCode ?? "CANDIDATE_FAILED",
            ref === left ? "left" : "right",
            undefined,
            true,
          ),
        };
      }
      return { kind: "candidate", clipId: meta.clipId, summary: handle.summary.remeasure.variant };
    };
    const leftResolved = await resolveMetrics(left);
    if ("error" in leftResolved) return leftResolved.error;
    const rightResolved = await resolveMetrics(right);
    if ("error" in rightResolved) return rightResolved.error;
    if ((leftResolved.kind === "source") !== (rightResolved.kind === "source")) {
      return fail("METRIC_RANGE_MISMATCH", "left", { left: leftResolved.kind, right: rightResolved.kind }, true);
    }
    if (leftResolved.clipId !== rightResolved.clipId) {
      return fail(
        "METRIC_RANGE_MISMATCH",
        "left",
        { leftClip: leftResolved.clipId, rightClip: rightResolved.clipId },
        true,
      );
    }
    const leftMetrics = filterMetric(leftResolved.summary, fields);
    const rightMetrics = filterMetric(rightResolved.summary, fields);
    const delta: Record<string, number> = {};
    for (const key of Object.keys(leftMetrics)) {
      const value = (rightMetrics[key] ?? 0) - leftMetrics[key]!;
      delta[key] = Math.round(value * 1000) / 1000;
    }
    return {
      ok: true,
      data: {
        left,
        right,
        scopeKind: leftResolved.kind,
        clipId: leftResolved.clipId,
        leftMetrics,
        rightMetrics,
        delta,
        note: "技术指标差量只描述测量事实，不代表用户偏好。",
      },
    };
  }
  if (name === "evaluate_result" || name === "evaluate_goal") {
    const ref = args["ref"] as string;
    const meta = resolveRef(ref);
    const handle = meta ? (preview?.getCandidate(ref) ?? null) : null;
    if (!meta || !handle) return fail("INVALID_REF", "ref");
    if (name === "evaluate_goal") {
      const goal = host.getGoal?.();
      const measured = handle.summary.remeasure;
      if (goal?.measurable && measured) {
        const { dry, variant } = measured;
        const checks = [];
        const missing: string[] = [];
        const loudness = loudnessMetric(goal, dry.lufs, variant.lufs);
        if (loudness) checks.push(loudness);
        const aliases: Record<string, keyof MetricSummary> = {
          snrMin: "snrDb",
          crestMin: "crestDb",
          sideMin: "sideMidDb",
          sibilanceMax: "sibilanceRatio",
          harshMax: "harshDb",
        };
        for (const [key, target] of Object.entries(goal.target)) {
          if (key === "lufs" || key === "lufsMin") continue;
          const metric = aliases[key] ?? (key.replace(/Delta$/, "") as keyof MetricSummary);
          const before = dry[metric],
            after = variant[metric];
          if (!Number.isFinite(before) || !Number.isFinite(after)) {
            missing.push(key);
            continue;
          }
          const delta = after - before;
          const actual = key.endsWith("Delta") ? delta : after;
          const tolerance = goal.tolerance[key] ?? 0;
          const passed =
            key.endsWith("Min") || key === "snrDbDelta"
              ? actual >= target - tolerance
              : key.endsWith("Max") || key === "truePeakDbtp" || key === "mudDbDelta" || key === "harshDbDelta"
                ? actual <= target + tolerance
                : Math.abs(actual - target) <= tolerance;
          checks.push({ metric: key, before, after, delta, target, tolerance, passed });
        }
        const hardIssues = clippingIssues(variant);
        return {
          ok: true,
          scopeRef: ref,
          data: {
            ref,
            clipId: meta.clipId,
            applicable: checks.length > 0,
            passed: checks.length > 0 && !missing.length && !hardIssues.length && checks.every((c) => c.passed),
            checks,
            missing,
            hardIssues,
            metrics: variant,
            note: "仅评估当前片段，全曲需独立复测。",
          },
        };
      }
      return {
        ok: true,
        scopeRef: ref,
        data: {
          ref,
          applicable: false,
          note: "本次没有设定可量化目标；听感与是否采纳由用户决定。",
          metrics: handle.summary.remeasure?.variant ?? null,
        },
      };
    }
    if (handle.summary.status !== "ready" || !handle.summary.remeasure) {
      return {
        ok: true,
        scopeRef: ref,
        data: {
          ref,
          status: handle.summary.status,
          failureCode: handle.summary.failureCode ?? null,
          failureMessage: handle.summary.failureMessage ?? null,
          ready: false,
        },
      };
    }
    return {
      ok: true,
      scopeRef: ref,
      data: {
        ref,
        ready: true,
        status: handle.summary.status,
        metrics: handle.summary.remeasure.variant,
        delta: handle.summary.remeasure.delta,
        hardIssues: clippingIssues(handle.summary.remeasure.variant),
        paramsFingerprint: handle.summary.paramsFingerprint,
        clipId: meta.clipId,
      },
    };
  }
  return fail("UNKNOWN_TOOL", "tool", undefined, false);
}
function clippingIssues(summary: MetricSummary): string[] {
  const issues: string[] = [];
  if (summary.clippingCount > 0) issues.push("CLIPPING");
  if (summary.peakDb > 0 || summary.truePeakDbtp > 0.5) issues.push("OVER_PEAK");
  return issues;
}
