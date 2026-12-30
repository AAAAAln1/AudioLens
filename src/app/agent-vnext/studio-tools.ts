/**
 * Studio 工具执行端：把模型/本地请求映射到真实只读事实、片段渲染与独立审批。
 *
 * - 引用（`source` / `clip` / `cN` / `pN`）在本会话本地绑定，跨源/换段/过期即失效。
 * - 所有写入类请求只生成独立审批卡，不在此执行；整曲提交与 Live 保留永远不由模型触发。
 */
import { AUDIO_SKILLS } from "../../core/agent/skills/registry";
import type { AgentGoalSpec, AgentTransaction } from "../../core/agent/types";
import { diffEffective, type CandidateSummary } from "../../core/agent/vnext/candidates";
import type { ToolCallContext, ToolInvokeOutcome, ToolPort } from "../../core/agent/vnext/dispatch";
import { lockKeyList, lockViolations, type LockSet } from "../../core/agent/vnext/locks";
import { mergeEffectiveChecked } from "../../core/agent/vnext/param-merge";
import type { DiagnosisReport } from "../../core/diagnose/types";
import type { MeasurementResult } from "../../core/measure/types";
import type { PresetIntensity } from "../../core/params/builtin-presets";
import type { ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import type { CandidateHandle, ClipSnapshot, StudioBase, StudioPreviewService } from "../studio-preview";
import { fail, readStudio } from "./studio-read";
import { renderStudio } from "./studio-render";

/** 已呈现/可引用的轮次信息。 */
export interface StudioRoundInfo {
  readonly roundId: string;
  readonly clip: ClipSnapshot;
  readonly base: StudioBase;
  readonly candidates: readonly CandidateHandle[];
  readonly equalLoudnessGroup: boolean;
  readonly equalLoudnessReason: string | null;
  readonly originalGainDb: number;
  readonly notes: readonly string[];
  readonly origin: "model" | "offline";
  readonly goal?: AgentGoalSpec | null;
}

/** 候选元信息（本地引用绑定）。 */
export interface CandidateMeta {
  readonly ref: string;
  readonly kind: "candidate" | "recipe";
  readonly generation: string;
  readonly clipId: string;
  readonly base: StudioBase;
  readonly effective: ParamState;
  readonly patch: Readonly<Record<string, unknown>>;
  readonly roundId: string | null;
  readonly directionId: string | null;
  readonly gridPoint: number | null;
}

/** 审批请求输入。 */
export interface HostApprovalInput {
  readonly stepId: string;
  readonly kind: "export" | "rollback";
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly summary: string;
}

/** 工具宿主依赖。 */
export interface StudioToolHost {
  readonly preview: StudioPreviewService | null;
  readonly getMeasurement: () => MeasurementResult | null;
  readonly getDiagnosis: () => DiagnosisReport | null;
  readonly getChain: () => ProcessChain;
  /** 源身份（与 StudioPreviewService 使用的 sourceVersion 相同）。 */
  readonly getSourceVersion: () => string;
  readonly getBaseParams: () => ParamState;
  readonly getLocks: () => LockSet;
  readonly getGoal?: () => AgentGoalSpec | null;
  readonly setGoal?: (goal: AgentGoalSpec) => void;
  readonly hasSelection?: () => boolean;
  readonly getLoudnessMode?: () => "equal" | "actual";
  /** 准备/选择片段（控制器可注入显式消息时间或已有选区）。 */
  readonly prepareClip?: (base: StudioBase, signal?: AbortSignal) => Promise<ClipSnapshot>;
  /** 交互呈现（present=true）。 */
  readonly onRound?: (round: StudioRoundInfo) => void;
  /** 当前可撤销事务。 */
  readonly getTransactions?: () => readonly AgentTransaction[];
  /** 生成独立审批卡（不执行）。 */
  readonly requestApproval?: (input: HostApprovalInput) => { readonly token: string } | null;
  readonly canExport?: () => boolean;
}

/** 候选给模型/UI 的视图。 */
export interface CandidateView {
  readonly ref: string;
  readonly status: CandidateSummary["status"];
  readonly source: CandidateSummary["source"];
  readonly effectiveChanges: CandidateSummary["effectiveChanges"];
  readonly patch: Readonly<Record<string, unknown>>;
  readonly paramsFingerprint: string;
  readonly remeasure: CandidateSummary["remeasure"];
  readonly monitorGainDb: number | null;
  readonly equalLoudness: boolean;
  readonly failureCode?: string;
  readonly failureMessage?: string;
}

/**
 * 创建 Studio 工具端口。
 *
 * @param host 宿主依赖
 * @returns 工具端口与引用查询
 */
export function createStudioToolPort(host: StudioToolHost) {
  const preview = host.preview;
  const refs = new Map<string, CandidateMeta & { recipe?: unknown }>();
  let refSeq = 0;
  let recipeSeq = 0;
  let activeClip: ClipSnapshot | null = null;
  let targetVersion = 0;
  let activeBase: StudioBase | null = null;
  let lastCallError: string | null = null;

  const currentBaseVersion = (): string => {
    try {
      return host.getSourceVersion();
    } catch {
      return "missing";
    }
  };

  const syncGeneration = (): void => {
    const baseVersion = currentBaseVersion();
    const clipId = activeClip?.clip.clipId ?? null;
    for (const [key, entry] of [...refs.entries()]) {
      const staleBase = entry.base.sourceVersion !== baseVersion;
      const staleClip = entry.kind === "candidate" && clipId !== null && entry.clipId !== clipId;
      const staleRecipeClip =
        entry.kind === "recipe" && entry.clipId !== "pending" && clipId !== null && entry.clipId !== clipId;
      if (staleBase || staleClip || staleRecipeClip) refs.delete(key);
    }
  };

  const ensureBase = (): { base: StudioBase } | { error: ToolInvokeOutcome } => {
    if (!preview) {
      return {
        base: {
          params: host.getBaseParams(),
          sourceVersion: host.getSourceVersion(),
          chain: host.getChain(),
          capturedAt: Date.now(),
        },
      };
    }
    try {
      const captured = preview.captureBase();
      if (activeBase && activeBase.sourceVersion !== captured.sourceVersion) {
        activeBase = null;
        activeClip = null;
        for (const key of [...refs.keys()]) refs.delete(key);
      }
      if (!activeBase) activeBase = captured;
      return { base: activeBase };
    } catch (error) {
      const code = (error as { code?: string } | null)?.code ?? "CLIP_SOURCE_MISSING";
      return { error: fail(code, "scope", undefined, false) };
    }
  };

  const ensureClip = async (
    signal?: AbortSignal,
  ): Promise<{ clip: ClipSnapshot; base: StudioBase } | { error: ToolInvokeOutcome }> => {
    const ensured = ensureBase();
    if ("error" in ensured) return ensured;
    const base = ensured.base;
    if (activeClip && activeClip.clip.sourceId === base.sourceVersion) {
      syncGeneration();
      return { clip: activeClip, base };
    }
    if (!preview) return { error: fail("CLIP_SOURCE_MISSING", "scope", undefined, false) };
    try {
      const clip = host.prepareClip
        ? await host.prepareClip(base, signal)
        : await preview.prepareClip({ base, ...(signal ? { signal } : {}) });
      if (signal?.aborted || activeBase !== base || currentBaseVersion() !== base.sourceVersion)
        return { error: fail("CLIP_SOURCE_CHANGED", "scope", undefined, false) };
      activeClip = clip;
      syncGeneration();
      return { clip, base };
    } catch (error) {
      const code = (error as { code?: string } | null)?.code ?? "CLIP_READ_FAILED";
      const message = error instanceof Error ? error.message : "无法准备试听片段";
      lastCallError = message;
      // render_preview 参数只含候选参数，模型改参数无法修复片段位置/源问题，不诱导盲调重试。
      return {
        error: fail(
          code,
          undefined,
          { reason: message, hint: "片段范围由用户指定时间、工作台选区或自动探测决定。" },
          !code.startsWith("CLIP_"),
        ),
      };
    }
  };

  const resolveRef = (ref: string): CandidateMeta | null => {
    if (!ref || ref === "source" || ref === "clip") return null;
    syncGeneration();
    const entry = refs.get(ref);
    if (!entry) return null;
    if (entry.kind === "candidate" && activeClip && entry.clipId !== activeClip.clip.clipId) return null;
    return entry;
  };

  const invoke = async (
    name: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolCallContext,
  ): Promise<ToolInvokeOutcome> => {
    lastCallError = null;
    if (name === "inspect_file") {
      const measurement = host.getMeasurement();
      const source = preview
        ? (() => {
            const base = ensureBase();
            if ("error" in base) return null;
            return base.base;
          })()
        : null;
      return {
        ok: true,
        data: {
          hasFile: Boolean(measurement || source),
          sampleRate: measurement?.sampleRate ?? null,
          channels: measurement?.channels ?? null,
          samplesPerChannel: measurement?.samplesPerChannel ?? null,
          durationSec: measurement
            ? Math.round((measurement.samplesPerChannel / measurement.sampleRate) * 100) / 100
            : null,
          hasSelection: host.hasSelection?.() ?? false,
          clipPrepared: Boolean(activeClip),
          resultPublished: host.canExport?.() ?? false,
        },
      };
    }
    if (name === "propose_params") {
      const skillId = args["skillId"] as string;
      const scope = args["scope"] as string;
      const intensity = (args["intensity"] as PresetIntensity | undefined) ?? "standard";
      const skill = AUDIO_SKILLS.skills.find((entry) => entry.id === skillId);
      if (!skill)
        return fail(
          "SKILL_NOT_FOUND",
          "skillId",
          AUDIO_SKILLS.skills.map((entry) => entry.id),
          true,
        );
      const ensured = ensureBase();
      if ("error" in ensured) return ensured.error;
      const base = ensured.base;
      let measurement: MeasurementResult | null = null;
      if (scope === "clip") {
        const clip = await ensureClip(ctx.signal);
        if ("error" in clip) return clip.error;
        measurement = clip.clip.measurement;
      } else if (scope === "source") {
        measurement = host.getMeasurement();
      } else {
        return fail("INVALID_ARGS", "scope", ["source", "clip"], true);
      }
      if (!measurement) return fail("MEASUREMENT_UNAVAILABLE", "scope", ["clip"], true);
      try {
        const decision = skill.decide({ text: skill.name, measurement, params: base.params, intensity });
        const lockedKeys = lockKeyList(host.getLocks());
        const patch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(decision.patch)) {
          if (!lockedKeys.includes(key)) patch[key] = value;
        }
        const merged = mergeEffectiveChecked(base.params, patch, host.getChain());
        if (!merged.ok) {
          return fail(merged.code, merged.field, merged.allowed, merged.retryable);
        }
        const violations = lockViolations(base.params, merged.state, host.getLocks());
        if (violations.length > 0) {
          const first = violations[0]!;
          return fail("PROTECTED_PARAM", `params.${first.key}`, { expected: first.expected }, true);
        }
        const ref = `p${++recipeSeq}`;
        syncGeneration();
        refs.set(ref, {
          ref,
          kind: "recipe",
          generation: base.sourceVersion,
          clipId: scope === "clip" ? (activeClip?.clip.clipId ?? "pending") : "pending",
          base,
          effective: merged.state,
          patch,
          roundId: null,
          directionId: skill.id,
          gridPoint: null,
          recipe: { skillId: skill.id, target: decision.target, evidence: decision.evidence },
        });
        return {
          ok: true,
          scopeRef: ref,
          data: {
            ref,
            skillId: skill.id,
            skillName: skill.name,
            evidence: decision.evidence,
            target: decision.target,
            patch,
            effectiveChanges: diffEffective(base.params, merged.state),
            note: "这是本机技能给出的候选配方，尚未试听或应用；可据此再改或用 render_preview 试算。",
          },
        };
      } catch {
        return fail("SKILL_FAILED", "skillId", undefined, false);
      }
    }
    if (name === "rollback_params") {
      const transactionId = args["transactionId"] as string;
      const transaction = host
        .getTransactions?.()
        .find((entry) => entry.transactionId === transactionId && entry.undoAvailable);
      if (!transaction)
        return fail(
          "TRANSACTION_NOT_FOUND",
          "transactionId",
          host
            .getTransactions?.()
            .filter((entry) => entry.undoAvailable)
            .map((entry) => entry.transactionId) ?? [],
          false,
        );
      const approval = host.requestApproval?.({
        stepId: ctx.stepId ?? ctx.callId,
        kind: "rollback",
        tool: "rollback_params",
        args: { transactionId },
        summary: `撤销全曲修改 ${transactionId}`,
      });
      if (!approval) return fail("APPROVAL_UNAVAILABLE", "transactionId", undefined, false);
      return {
        ok: true,
        scopeRef: transactionId,
        data: {
          approval: { token: approval.token, kind: "rollback", transactionId },
          note: "已生成独立审批卡，等待用户确认；未执行任何撤销。",
        },
      };
    }
    if (name === "export_audio") {
      if (!(host.canExport?.() ?? false)) {
        return fail("EXPORT_NOT_AVAILABLE", "exports", { reason: "no_published_result" }, false);
      }
      const approval = host.requestApproval?.({
        stepId: ctx.stepId ?? ctx.callId,
        kind: "export",
        tool: "export_audio",
        args: {},
        summary: "导出当前已发布结果为 WAV",
      });
      if (!approval) return fail("APPROVAL_UNAVAILABLE", "exports", undefined, false);
      return {
        ok: true,
        data: {
          approval: { token: approval.token, kind: "export" },
          note: "已生成独立导出审批卡，等待用户确认；未下载任何文件。",
        },
      };
    }
    if (name === "render_preview") {
      const prepared = await ensureClip(ctx.signal);
      if ("error" in prepared) return prepared.error;
      return renderStudio(
        host,
        args,
        ctx,
        prepared,
        refs,
        resolveRef,
        () => `c${++refSeq}`,
        () =>
          activeClip === prepared.clip && currentBaseVersion() === prepared.base.sourceVersion && !ctx.signal.aborted,
      );
    }
    return readStudio(host, name, args, () => ensureClip(ctx.signal), resolveRef);
  };

  const port: ToolPort = {
    invoke,
    version: () => {
      syncGeneration();
      return `${currentBaseVersion()}|${targetVersion}|${activeClip?.clip.clipId ?? "none"}|${JSON.stringify(host.getLocks().keys)}`;
    },
  };

  const reset = (): void => {
    targetVersion++;
    refs.clear();
    activeClip = null;
    activeBase = null;
    // 编号只增不复用，避免旧消息中的引用绑定新候选。
  };

  return {
    port,
    reset,
    resolveRef,
    getCandidateMeta: (ref: string): CandidateMeta | null => resolveRef(ref),
    getActiveClip: (): ClipSnapshot | null => activeClip,
    setActiveClip: (clip: ClipSnapshot | null): void => {
      activeClip = clip;
      syncGeneration();
    },
    lastCallError: () => lastCallError,
  };
}

export type StudioToolPort = ReturnType<typeof createStudioToolPort>;
