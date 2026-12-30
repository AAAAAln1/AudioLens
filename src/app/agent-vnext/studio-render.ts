import type { ToolCallContext, ToolInvokeOutcome } from "../../core/agent/vnext/dispatch";
import { immutableLockKeys, lockViolations } from "../../core/agent/vnext/locks";
import { linkedSwitch, mergeEffectiveChecked } from "../../core/agent/vnext/param-merge";
import { planLoudness } from "../../core/agent/loudness";
import type {
  CandidateHandle,
  ClipSnapshot,
  RenderVariantInput,
  StudioBase,
  StudioPreviewService,
} from "../studio-preview";
import { fail } from "./studio-read";
import type { CandidateMeta, CandidateView, StudioToolHost } from "./studio-tools";

function viewOf(handle: CandidateHandle): CandidateView {
  const summary = handle.summary;
  return {
    ref: summary.id,
    status: summary.status,
    source: summary.source,
    effectiveChanges: summary.effectiveChanges,
    patch: summary.patch,
    paramsFingerprint: summary.paramsFingerprint,
    remeasure: summary.remeasure,
    monitorGainDb: summary.monitorGainDb,
    equalLoudness: summary.equalLoudness,
    ...(summary.failureCode ? { failureCode: summary.failureCode } : {}),
    ...(summary.failureMessage ? { failureMessage: summary.failureMessage } : {}),
  };
}

// 空白工作台的单模块试听不附带默认去嗡、自动均衡和压缩。开关进入可见差异及指纹，提交复用同一组参数。
function isolateSingleEffect(host: StudioToolHost, base: StudioBase, patch: Record<string, unknown>): void {
  if (base.chain !== "product" || host.canExport?.() || Object.values(base.params).some((p) => p.source !== "default"))
    return;
  const modules = new Set(Object.keys(patch).map((key) => key.split(".")[0]));
  const [effect] = modules;
  if (modules.size !== 1 || !effect || !["transient", "denoise", "deEsser"].includes(effect)) return;
  if (patch[`${effect}.enabled`] !== true) return;
  const locks = host.getLocks().keys;
  for (const key of ["filter.autoRepair", "eq.enabled", "dynamics.enabled"]) {
    if (base.params[key]?.value === true && !locks[key]) patch[key] = false;
  }
}

export async function renderStudio(
  host: StudioToolHost,
  args: Readonly<Record<string, unknown>>,
  ctx: ToolCallContext,
  { clip, base }: { clip: ClipSnapshot; base: StudioBase },
  refs: Map<string, CandidateMeta>,
  resolveRef: (ref: string) => CandidateMeta | null,
  nextId: () => string,
  isCurrent: () => boolean,
): Promise<ToolInvokeOutcome> {
  const preview = host.preview;
  if (!preview || !isCurrent()) return fail("CLIP_SOURCE_CHANGED", "scope", undefined, false);
  const present = args.present === true;
  const variants = args.variants as { ref?: string; params?: Record<string, unknown> }[];
  const renderVariants: RenderVariantInput[] = [];
  const locks = host.getLocks();
  // 整批校验完成后才允许启动第一版 DSP。
  for (const [index, variant] of variants.entries()) {
    const parent = variant.ref ? resolveRef(variant.ref) : null;
    if (variant.ref && !parent) return fail("INVALID_REF", `variants[${index}].ref`);
    const patch = { ...parent?.patch, ...variant.params };
    if (!parent) isolateSingleEffect(host, base, patch);
    const target = host.getGoal?.();
    if (target && base.chain === "product") {
      const checked = planLoudness(target, patch, host.getMeasurement()?.lufs, patch["loudness.targetLufs"]);
      host.setGoal?.(checked);
    }
    const merged = mergeEffectiveChecked(base.params, patch, base.chain);
    if (!merged.ok) return fail(merged.code, merged.field, merged.allowed, merged.retryable);
    const violation = lockViolations(base.params, merged.state, locks)[0];
    if (violation) return fail("PROTECTED_PARAM", violation.key, { expected: violation.expected });
    for (const key of merged.corrected) patch[key] = merged.state[key]?.value;
    for (const key of Object.keys(patch)) {
      const toggle = linkedSwitch(key);
      if (toggle && merged.state[toggle]?.value === false && !Object.hasOwn(patch, toggle))
        return fail("MODULE_DISABLED", key, { linkedSwitch: toggle });
    }
    renderVariants.push({
      id: nextId(),
      parentId: parent?.ref ?? null,
      source: ctx.decisionId === 0 ? "offline" : parent?.kind === "recipe" ? "skill" : "model",
      target: host.getGoal?.()?.type ?? "clip",
      protections: immutableLockKeys(locks),
      patch,
      effective: merged.state,
    });
  }
  const roundId = `r-${Date.now().toString(36)}-${renderVariants[0]!.id}`;
  let batch: Awaited<ReturnType<StudioPreviewService["renderCandidates"]>>;
  try {
    batch = await preview.renderCandidates({
      base,
      clipId: clip.clip.clipId,
      variants: renderVariants,
      mode: host.getLoudnessMode?.() ?? "equal",
      comparison: clip.comparison,
      roundId,
      signal: ctx.signal,
      ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? "TOOL_FAILED";
    return fail(code, "variants", undefined, code !== "PROCESS_ABORTED" && code !== "CLIP_SOURCE_CHANGED");
  }
  if (ctx.signal.aborted || !isCurrent()) return fail("CLIP_SOURCE_CHANGED", "scope", undefined, false);
  const handles = batch.candidates;
  const views = handles.map(viewOf);
  for (const variant of renderVariants) {
    const handle = handles.find((entry) => entry.summary.id === variant.id);
    if (!handle || handle.summary.status !== "ready") continue;
    refs.set(variant.id, {
      ref: variant.id,
      kind: "candidate",
      generation: base.sourceVersion,
      clipId: clip.clip.clipId,
      base,
      effective: variant.effective,
      patch: variant.patch,
      roundId: present ? batch.roundId : null,
      directionId: null,
      gridPoint: null,
    });
  }
  const readyHandles = handles.filter((entry) => entry.summary.status === "ready" && entry.pcm);
  if (readyHandles.length === 0) {
    const failures = views
      .filter((entry) => entry.status === "failed")
      .map((entry) => ({
        ref: entry.ref,
        code: entry.failureCode ?? "CANDIDATE_FAILED",
        message: entry.failureMessage ?? "",
      }));
    return fail("CANDIDATE_FAILED", "variants", { failures, clipId: clip.clip.clipId }, true);
  }
  const rangeLabel = `${(clip.clip.start / clip.clip.sampleRate).toFixed(1)}–${(clip.clip.end / clip.clip.sampleRate).toFixed(1)} s`;
  const data = {
    present,
    roundId: batch.roundId,
    clipId: clip.clip.clipId,
    clip: {
      start: clip.clip.start,
      end: clip.clip.end,
      sampleRate: clip.clip.sampleRate,
      channels: clip.clip.channels,
      seconds: (clip.clip.end - clip.clip.start) / clip.clip.sampleRate,
      rangeLabel,
      comparison: clip.comparison,
      notes: clip.notes,
    },
    candidates: views,
    candidateRefs: views.map((entry) => entry.ref),
    duplicates: batch.duplicates,
    equalLoudnessGroup: batch.equalLoudnessGroup,
    equalLoudnessReason: batch.equalLoudnessReason,
    originalGainDb: batch.originalGainDb,
    singleVersionReason:
      readyHandles.length === 1
        ? handles.length > 1
          ? "另一版与已保留版本等效或未通过核验，仅显示一版"
          : clip.comparison
            ? null
            : "片段过短或响度不可靠，仅试听原声或单版"
        : null,
  };
  if (present) {
    host.onRound?.({
      roundId: batch.roundId,
      clip,
      base,
      candidates: handles,
      equalLoudnessGroup: batch.equalLoudnessGroup,
      equalLoudnessReason: batch.equalLoudnessReason,
      originalGainDb: batch.originalGainDb,
      notes: clip.notes,
      origin: ctx.decisionId === 0 ? "offline" : "model",
    });
  }
  return { ok: true, scopeRef: readyHandles[0]!.summary.id, data, dsp: batch.dsp };
}
