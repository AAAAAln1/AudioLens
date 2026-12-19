/**
 * 产品链两遍式规划：先统计全曲需求（EQ 功率谱、响度、真峰值、峰值限制），
 * 再以静态操作序列渲染，保证分块与整段一致且内存有界。
 */
import { isAudioSource } from "../audio/AudioSource";
import { AudioLensError } from "../errors";
import { buildGainCurve, eqGainForPower } from "./eq";
import { StreamingLoudness, StreamingTruePeak } from "../measure/streaming-loudness";
import { buildStages, EqPowerFrames, runPass, type PassOptions } from "./product-pass";
import { basePlan, type PlanInput, type ProductPlan } from "./product-plan-base";
import { array, bool, eqSettings, num } from "./product-chain-helpers";
import { computeReferenceMatch } from "./reference-match";
import { DenoiseProbeStage } from "./chunk-stages/spectral";
import type { StaticOp } from "./chunk-stages/level";
import { linkedEnvelope, loudnessGoal, MAX_MAKEUP_DB, peakFrames } from "./loudness-policy";
import { MAX_REPLAY_BYTES, OutputBlocks, type LevelState } from "./level-replay";

/** 规划结果。 */
export interface PlanResult {
  /** 计划。 */
  readonly plan: ProductPlan;
  /** 计划级警告。 */
  readonly warnings: string[];
  /** 峰值收敛遍已渲染的输出（仅 collectOutput 时提供）。 */
  readonly rendered: Float32Array[] | null;
  /** 峰值收敛遍的阶段统计（用于阶段轨迹）。 */
  readonly finalPass: {
    readonly stagePeaks: Map<string, number>;
    readonly stageInputPeaks: Map<string, number>;
  };
}

/** 统计并渲染到立体声宽度阶段，保留精确缩放后的输入与原算法的电平读数。 */
async function prepareLevels(
  input: PlanInput,
  options: PassOptions,
  borrowed: Float32Array[] | null,
): Promise<{ state: LevelState; passes: number }> {
  const { params, sampleRate, input: audio } = input;
  const meta = isAudioSource(audio) ? audio.meta : { channels: audio.length, totalSamples: audio[0]?.length ?? 0 };
  const total = meta.totalSamples;
  const channels = meta.channels;
  let plan = basePlan(input);
  let passes = 0;
  const report = (stageName: string, completed: number, totalStages: number): void => {
    input.onProgress?.({ stageName, completedStages: completed, totalStages });
  };
  // 参考匹配：目标曲线与响度覆盖。
  let loudnessTargetOverride: number | null = null;
  let eqTarget: number[] | null = null;
  if (bool(params, "reference.enabled", false) && input.reference) {
    const match = computeReferenceMatch(input.metricsBefore, input.reference, {
      enabled: true,
      blend: num(params, "reference.blend", 0.5),
      maxBoostDb: num(params, "reference.maxBoostDb", 3),
      maxCutDb: num(params, "reference.maxCutDb", 3),
      matchLoudness: bool(params, "reference.matchLoudness", true),
      matchWidth: bool(params, "reference.matchWidth", false),
    });
    eqTarget = array(params, "eq.target").map((value, index) => value + (match.gains[index] ?? 0));
    if (bool(params, "reference.matchLoudness", true) && Number.isFinite(input.reference.lufs)) {
      loudnessTargetOverride = match.targetLufs;
    }
    plan.warnings.push(...match.warnings, `REFERENCE_FINGERPRINT_${match.fingerprint}`);
  }
  // Pass A：EQ 功率谱与降噪噪声谱。
  const eqEnabled = bool(params, "eq.enabled", true);
  const eqSettingsValue = eqSettings(params, eqTarget);
  const fixedGain = eqEnabled && bool(params, "eq.fixedGain", false) && !eqTarget;
  const eqPower = eqEnabled && !fixedGain ? new EqPowerFrames(total) : null;
  if (fixedGain) {
    // 直接应用有界的相对增益，避免把原曲低频当作偏离参考谱的误差。
    const { targetDb, maxCutDb, maxBoostDb, onlyCut, fftSize, smoothingBins } = eqSettingsValue;
    const gains = targetDb.map((db, i) =>
      Math.max(-(maxCutDb[i] ?? 0), Math.min(db * eqSettingsValue.step, onlyCut ? 0 : (maxBoostDb[i] ?? 0))),
    );
    plan = { ...plan, eqGain: buildGainCurve(gains, fftSize, sampleRate, smoothingBins) };
  }
  const denoiseProbe = plan.denoise ? new DenoiseProbeStage(total, sampleRate) : null;
  if (eqPower || denoiseProbe) {
    const probePlan: ProductPlan = { ...plan, eqGain: null };
    const stages = buildStages(probePlan, params, sampleRate, channels, total, [], []);
    if (denoiseProbe) {
      stages[4] = denoiseProbe;
    }
    report("统计 EQ 与降噪", 0, 6);
    await runPass(audio, sampleRate, stages, eqPower ? { eqPower } : {}, {
      ...options,
      stopAfter: 8,
      recordPeaks: false,
    });
    passes += 1;
    if (eqPower) {
      const power = eqPower.finish();
      const planned = eqGainForPower(power, sampleRate, eqSettingsValue, input.signal);
      plan = { ...plan, eqGain: planned.gain };
      plan.warnings.push(...planned.warnings);
    }
    if (denoiseProbe) {
      const percentile = Math.max(1, Math.min(30, plan.denoise?.noisePercentile ?? 10)) / 100;
      const analysis = denoiseProbe.finish(percentile);
      plan = {
        ...plan,
        denoise: plan.denoise ? { ...plan.denoise, analysis } : null,
      };
    }
  }
  report("统计全曲特征", 1, 6);
  // 超预算时只借用最终输出区，不再分配独立的中间 PCM。流式来源仍按块读取。
  const bytes = total * channels * Float32Array.BYTES_PER_ELEMENT;
  const reuse = input.collectOutput && !isAudioSource(audio);
  const prefix: Float32Array[][] = [];
  const prefixWarnings = new Map<string, string[]>();
  const announce = reuse && input.renderProgress?.onStage ? { onStage: input.renderProgress.onStage } : {};
  let dynamicsOptions = options;
  // 瞬态和饱和可能触发两次校准。先固定其输入，避免重复运行降噪、去混响和 EQ。
  if (reuse && !borrowed && (plan.transient || plan.saturation)) {
    const pass = await runPass(
      audio,
      sampleRate,
      buildStages(plan, params, sampleRate, channels, total),
      { stageWarnings: prefixWarnings },
      { ...options, ...announce, stopAfter: 10, capture: prefix },
    );
    passes += 1;
    dynamicsOptions = { ...options, resume: { start: 11, blocks: prefix, pass } };
  }
  const capture = reuse && (!prefix.length || bytes * 2 <= MAX_REPLAY_BYTES);
  const loudnessEnabled = bool(params, "loudness.enabled", true) && bool(params, "loudness.normalize", true);
  // Pass B：全曲统计（响度输入、瞬态/饱和输入输出峰值、压缩输出峰值、相关度）。
  const collectScales = async (measureLevels = loudnessEnabled) => {
    const loudness = new StreamingLoudness(channels, sampleRate);
    const truePeak = new StreamingTruePeak(channels);
    const blocks: Float32Array[][] = [];
    const target = borrowed ? new OutputBlocks(borrowed) : null;
    const stageWarnings = new Map(prefixWarnings);
    const stages = buildStages(plan, params, sampleRate, channels, total, [], []);
    const pass = await runPass(
      audio,
      sampleRate,
      stages,
      {
        ...(measureLevels ? { inputStats: { loudness, truePeak } } : {}),
        ...(capture && input.stageWarnings ? { stageWarnings } : {}),
      },
      {
        ...dynamicsOptions,
        ...announce,
        stopAfter: 15,
        ...(capture ? { capture: target ?? blocks } : {}),
      },
    );
    target?.finish();
    passes += 1;
    const levels = measureLevels
      ? { lufs: loudness.integratedLufs(), lra: loudness.loudnessRange(), tp: truePeak.finish() }
      : null;
    return { levels, pass, stageWarnings, blocks: target?.blocks ?? blocks };
  };
  let stats = await collectScales();
  let scales = computeScales(plan, stats.pass.stagePeaks, stats.pass.stageInputPeaks);
  let levels = stats.levels;
  if (scales.changed) {
    plan = scales.plan;
    stats.blocks.length = 0;
    stats = await collectScales();
    levels = stats.levels;
    scales = computeScales(plan, stats.pass.stagePeaks, stats.pass.stageInputPeaks);
    // 保留原算法第二遍的响度读数，实际渲染必须使用最终缩放（包括低于收敛容差的变化）。
    const stale =
      plan.transient?.scale !== scales.plan.transient?.scale ||
      plan.saturation?.scale !== scales.plan.saturation?.scale ||
      plan.dynamics13?.scale !== scales.plan.dynamics13?.scale ||
      plan.dynamics14?.scale !== scales.plan.dynamics14?.scale;
    plan = scales.plan;
    if (capture && stale) {
      stats.blocks.length = 0;
      stats = await collectScales(false);
    }
  }
  const resume = stats.blocks.length ? { start: 16, blocks: stats.blocks, pass: stats.pass } : dynamicsOptions.resume;
  const stageWarnings = capture ? stats.stageWarnings : prefixWarnings;
  return { state: { plan, loudnessTargetOverride, levels, stageWarnings, resume }, passes };
}

/** 规划产品链，始终重新执行电平处理、峰值收敛和输出。 */
export async function planProduct(input: PlanInput): Promise<PlanResult> {
  const { params, sampleRate, input: audio } = input;
  const { totalSamples: total, channels } = isAudioSource(audio)
    ? audio.meta
    : { channels: audio.length, totalSamples: audio[0]?.length ?? 0 };
  const options: PassOptions = {
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.chunkSamples ? { chunkSamples: input.chunkSamples } : {}),
  };
  const cached = input.replay ? await input.replay.take(input) : null;
  if (input.signal?.aborted) throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
  const borrowed =
    input.collectOutput && !isAudioSource(audio) && total * channels * Float32Array.BYTES_PER_ELEMENT > MAX_REPLAY_BYTES
      ? Array.from({ length: channels }, () => new Float32Array(total))
      : null;
  const prepared = cached ? { state: cached, passes: 0 } : await prepareLevels(input, options, borrowed);
  const { levels, resume, loudnessTargetOverride, stageWarnings } = prepared.state;
  let { plan } = prepared.state;
  let passes = prepared.passes;
  if (cached && resume && input.renderProgress?.onStage) {
    let index = 0;
    for (const id of resume.pass.stageInputPeaks.keys()) input.renderProgress.onStage(index++, id);
  }
  for (const [id, values] of stageWarnings) input.stageWarnings?.set(id, values);
  const levelOptions: PassOptions = resume ? { ...options, resume } : options;
  const goal = loudnessGoal(params, input.metricsBefore.lufs, levels, loudnessTargetOverride);
  const ceiling = num(params, "loudness.targetTruePeakDbtp", -1);
  const iterations = Math.round(num(params, "peak.peakIterations", 4));
  const warnings: string[] = [...plan.warnings];
  const loudnessOps: StaticOp[] = [];
  if (levels && !goal) warnings.push("LOUDNESS_SILENCE");
  if (levels && goal) loudnessOps.push({ kind: "gain", gainDb: goal.target - levels.lufs });
  plan = { ...plan, loudnessOps };
  const frames = peakFrames(total, sampleRate, ceiling);
  // 整段模式在收敛遍同时收集渲染输出，避免最后再做一遍完整渲染。
  const rendered =
    borrowed ?? (input.collectOutput ? Array.from({ length: channels }, () => new Float32Array(total)) : null);
  const peakOps: StaticOp[] = [];
  const measurePeak = async (first = false) => {
    const truePeak = new StreamingTruePeak(channels, first ? frames : undefined);
    const loudness = new StreamingLoudness(channels, sampleRate);
    const stages = buildStages(plan, params, sampleRate, channels, total, loudnessOps, peakOps);
    let offset = 0;
    const sink = rendered
      ? (chunk: Float32Array[]): void => {
          const length = chunk[0]?.length ?? 0;
          if (offset + length > total || chunk.length !== channels || chunk.some((c) => c.length !== length)) {
            throw new AudioLensError("PROCESS_OUTPUT_INVALID", "处理输出块长度或声道数异常");
          }
          for (let c = 0; c < channels; c += 1) rendered[c]!.set(chunk[c]!, offset);
          offset += length;
        }
      : undefined;
    // 16–18 段等长且无延迟，写回时本块已完整读完。重试不能再读被覆盖的视图。
    const sourceOptions = borrowed && !first ? options : levelOptions;
    const pass = await runPass(
      audio,
      sampleRate,
      stages,
      {
        peakStats: truePeak,
        ...(input.stageWarnings ? { stageWarnings: input.stageWarnings } : {}),
      },
      { ...sourceOptions, ...(first ? input.renderProgress : {}), stopAfter: rendered ? 18 : 17 },
      (chunk) => {
        if (goal) loudness.push(chunk);
        sink?.(chunk);
      },
    );
    if (rendered && offset !== total) {
      throw new AudioLensError("PROCESS_OUTPUT_INVALID", `处理输出长度异常：期望 ${total}，实际 ${offset}`);
    }
    passes += 1;
    loudness.finish();
    return { peak: truePeak.finish(), lufs: loudness.integratedLufs(), pass };
  };
  let measuredPeak = await measurePeak(true);
  let makeup = 0;
  for (let i = 0; i < iterations; i += 1) {
    const error = goal && Number.isFinite(measuredPeak.lufs) ? goal.target - measuredPeak.lufs : 0;
    if (measuredPeak.peak <= ceiling && Math.abs(error) < 0.01) break;
    const next = Math.min(MAX_MAKEUP_DB, makeup + error);
    if (i > 0 && Math.abs(next - makeup) < 0.005) break;
    makeup = next;
    // 始终从首遍的峰值计算包络，不能把上一轮的衰减重复施加到原始信号上。
    plan = { ...plan, envelope: linkedEnvelope(frames, sampleRate, ceiling, makeup) };
    const previous = measuredPeak;
    measuredPeak = await measurePeak();
    if (i > 0 && Math.abs(previous.lufs - measuredPeak.lufs) < 0.005) break;
  }
  if (measuredPeak.peak > ceiling) {
    peakOps.push({ kind: "gain", gainDb: ceiling - measuredPeak.peak - 0.001 });
    measuredPeak = await measurePeak();
  }
  if (measuredPeak.peak > ceiling) warnings.push("PEAK_TARGET_NOT_REACHED");
  if (goal) {
    const miss = goal.fixed ? Math.abs(measuredPeak.lufs - goal.target) : goal.minimum - measuredPeak.lufs;
    if (!Number.isFinite(miss) || miss > 0.05) warnings.push("LOUDNESS_TARGET_NOT_REACHED");
  }
  input.onProgress?.({ stageName: "规划完成", completedStages: 6, totalStages: 6 });
  if (!borrowed && !input.signal?.aborted) input.replay?.save(prepared.state);
  return {
    plan: { ...plan, peakOps, warnings: Array.from(new Set(warnings)), passes },
    warnings: Array.from(new Set(warnings)),
    rendered,
    finalPass: measuredPeak.pass,
  };
}

/**
 * 由阶段峰值计算各阶段缩放。
 *
 * @param plan 计划
 * @param stagePeaks 阶段输出峰值
 * @param stageInputPeaks 阶段输入峰值
 * @returns 新计划与是否变化
 */
function computeScales(
  plan: ProductPlan,
  stagePeaks: Map<string, number>,
  stageInputPeaks: Map<string, number>,
): { plan: ProductPlan; changed: boolean } {
  let changed = false;
  const dbToLinear = (db: number): number => (db <= -120 ? 0 : Math.pow(10, db / 20));
  const transient = plan.transient;
  if (transient) {
    const inputPeak = dbToLinear(stageInputPeaks.get("transient") ?? -120);
    const outputPeak = dbToLinear(stagePeaks.get("transient") ?? -120);
    const limit = inputPeak * Math.pow(10, 1 / 20);
    const scale = outputPeak > 0 ? Math.min(1, (transient.scale * limit) / outputPeak) : 1;
    if (Math.abs(scale - transient.scale) > 1e-9) {
      changed = true;
    }
    plan = { ...plan, transient: { settings: transient.settings, scale } };
  }
  const saturation = plan.saturation;
  if (saturation) {
    const inputPeak = dbToLinear(stageInputPeaks.get("saturation") ?? -120);
    const outputPeak = dbToLinear(stagePeaks.get("saturation") ?? -120);
    const limit = inputPeak * Math.pow(10, 2 / 20);
    const scale = outputPeak > 0 ? Math.min(1, (saturation.scale * limit) / outputPeak) : 1;
    if (Math.abs(scale - saturation.scale) > 1e-9) {
      changed = true;
    }
    plan = { ...plan, saturation: { settings: saturation.settings, scale } };
  }
  const dynamics13 = plan.dynamics13;
  if (dynamics13) {
    const outputPeak = dbToLinear(stagePeaks.get("multiband-compression") ?? -120);
    const scale = outputPeak > 0 ? Math.min(1, dynamics13.scale / outputPeak) : 1;
    if (Math.abs(scale - dynamics13.scale) > 1e-9) {
      changed = true;
    }
    plan = { ...plan, dynamics13: { settings: dynamics13.settings, scale } };
  }
  const dynamics14 = plan.dynamics14;
  if (dynamics14) {
    const outputPeak = dbToLinear(stagePeaks.get("upward-compression") ?? -120);
    const scale = outputPeak > 0 ? Math.min(1, dynamics14.scale / outputPeak) : 1;
    if (Math.abs(scale - dynamics14.scale) > 1e-9) {
      changed = true;
    }
    plan = { ...plan, dynamics14: { settings: dynamics14.settings, scale } };
  }
  return { plan, changed };
}

export type { PlanInput, ProductPlan } from "./product-plan-base";
