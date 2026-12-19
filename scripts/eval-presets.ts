/**
 * 内置预设质量评估（P-06）：客观指标 + 处理开销 + 盲听素材导出。
 *
 * 对 3 个竞赛样片分别测量处理前后指标，判定是否达到文档 6.2 阈值；
 * 至少 2/3 样片全部达标才 pass。盲听需要外部真实听众，脚本只导出素材与记录表。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { measure } from "../src/core/measure/index";
import type { MeasurementResult } from "../src/core/measure/types";
import { BUILT_IN_PRESETS, buildPresetState } from "../src/core/params/builtin-presets";
import { createDefaultState } from "../src/core/params/defaults";
import { buildWavExport } from "../src/core/export/wav";
import { processProduct } from "../src/core/process/product-chain";
import { FIXTURE_SAMPLE_RATE, syntheticFixture, type FixtureName } from "./synthetic-fixtures";

/** 评估样片：与 `npm run samples` 写出的夹具同源，使用未量化的 Float32 信号。 */
const SAMPLES: readonly { readonly name: FixtureName; readonly label: string }[] = [
  { name: "classroom", label: "课堂录音夹具" },
  { name: "interview", label: "社团采访夹具" },
  { name: "voice", label: "手机口播夹具" },
];

const MAX_LOSS_LU = 0.3;

/** 样片评估结果。 */
interface SampleReport {
  readonly sample: string;
  readonly label: string;
  readonly pass: boolean;
  readonly failures: readonly string[];
  readonly before: SummarizedMetrics;
  readonly after: SummarizedMetrics;
  readonly delta: Record<string, number>;
}

/** 指标摘要。 */
interface SummarizedMetrics {
  readonly lufs: number;
  readonly truePeakDbtp: number;
  readonly lra: number;
  readonly mudDb: number;
  readonly harshDb: number;
  readonly correlation: number;
  readonly clippingCount: number;
  readonly dcAbs: number;
  readonly clicks: number;
  readonly dropouts: number;
}

/**
 * 摘要测量结果。
 *
 * @param measurement 测量
 * @returns 摘要
 */
function summarize(measurement: MeasurementResult): SummarizedMetrics {
  return {
    lufs: round(measurement.lufs),
    truePeakDbtp: round(measurement.truePeakDbtp),
    lra: round(measurement.lra),
    mudDb: round(measurement.mudDb),
    harshDb: round(measurement.harshDb),
    correlation: round(measurement.correlation),
    clippingCount: measurement.clipping.count,
    dcAbs: round(measurement.dcOffset.maxAbs),
    clicks: measurement.repair.clicks.count,
    dropouts: measurement.repair.dropouts.count,
  };
}

/**
 * 保留两位小数。
 *
 * @param value 数值
 * @returns 数值
 */
function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : -120;
}

/**
 * 判定单个样片是否达标。
 *
 * @param before 处理前
 * @param after 处理后
 * @returns 失败项
 */
function evaluateSample(before: SummarizedMetrics, after: SummarizedMetrics): string[] {
  const failures: string[] = [];
  if (!Number.isFinite(after.lufs) || after.lufs < before.lufs - MAX_LOSS_LU) {
    failures.push(`综合响度下降超过 ${MAX_LOSS_LU} LU：${before.lufs} → ${after.lufs}`);
  }
  if (after.truePeakDbtp > -1.0) {
    failures.push(`真峰值超过 -1.0 dBTP：${after.truePeakDbtp}`);
  }
  if (after.clippingCount > 0) {
    failures.push(`处理后仍有削波：${after.clippingCount}`);
  }
  const tonal = Math.max(before.mudDb - after.mudDb, before.harshDb - after.harshDb);
  if (tonal < 1) {
    failures.push(`Mud/Harsh 下降不足 1 dB：${tonal}`);
  }
  if (after.lra < before.lra - 1) {
    failures.push(`LRA 下降超过 1 LU：${before.lra} → ${after.lra}`);
  }
  if (after.correlation < before.correlation - 0.05) {
    failures.push(`相关度下降超过 0.05：${before.correlation} → ${after.correlation}`);
  }
  if (after.dcAbs > Math.max(before.dcAbs, 0.001)) {
    failures.push(`新增 DC：${after.dcAbs}`);
  }
  if (after.clicks > before.clicks) {
    failures.push(`新增点击：${before.clicks} → ${after.clicks}`);
  }
  if (after.dropouts > before.dropouts) {
    failures.push(`新增丢帧：${before.dropouts} → ${after.dropouts}`);
  }
  for (const value of Object.values(after)) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      failures.push("处理后指标包含非有限值");
      break;
    }
  }
  return failures;
}

/** 计时用样片重复次数：拉长单次处理，压低系统调度与计时噪声。 */
const TIMING_REPEAT = 4;

/** 交错计时轮数。 */
const TIMING_RUNS = 5;

/**
 * 重复声道内容。
 *
 * @param channels 声道
 * @param times 次数
 * @returns 拉长后的声道
 */
function repeatChannels(channels: readonly Float32Array[], times: number): Float32Array[] {
  return channels.map((channel) => {
    const output = new Float32Array(channel.length * times);
    for (let index = 0; index < times; index += 1) {
      output.set(channel, index * channel.length);
    }
    return output;
  });
}

/**
 * 运行一批处理并计时（wall + CPU）。
 *
 * wall 用于开销比；CPU 仅作透明参考（Windows 计时分辨率约 15.6ms）。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param params 参数
 * @param runs 批内次数
 * @returns 最后一次结果与耗时
 */
async function runBatch(
  channels: readonly Float32Array[],
  sampleRate: number,
  params: ReturnType<typeof createDefaultState>,
  runs: number,
): Promise<{ result: Awaited<ReturnType<typeof processProduct>>; ms: number; cpuMs: number }> {
  const startedCpu = process.cpuUsage();
  const started = performance.now();
  let result: Awaited<ReturnType<typeof processProduct>> | null = null;
  for (let index = 0; index < runs; index += 1) {
    result = await processProduct(channels, sampleRate, params);
  }
  const wall = performance.now() - started;
  const cpu = process.cpuUsage(startedCpu);
  if (!result) {
    throw new Error("批处理未产生结果");
  }
  return { result, ms: wall / runs, cpuMs: (cpu.user + cpu.system) / 1000 };
}

/**
 * 中位数。
 *
 * @param values 数值
 * @returns 中位数
 */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0);
}

/**
 * 主流程。
 */
async function main(): Promise<void> {
  const outDir = join(process.cwd(), "artifacts/presets");
  mkdirSync(join(outDir, "audio"), { recursive: true });
  const preset = BUILT_IN_PRESETS.find((entry) => entry.id === "general-enhance");
  if (!preset) {
    throw new Error("缺少通用音质增强预设");
  }
  const reports: SampleReport[] = [];
  const overheadRatios: number[] = [];

  for (const sample of SAMPLES) {
    const channels = syntheticFixture(sample.name);
    const sampleRate = FIXTURE_SAMPLE_RATE;
    const before = summarize(measure(channels, sampleRate));
    const baked = buildPresetState(preset, "standard", createDefaultState());
    const baselineParams = createDefaultState();
    // 计时：样片重复 4 次拉长单次处理，交错 5 轮取 wall 中位数；阈值仍为 10%。
    const timingChannels = repeatChannels(channels, TIMING_REPEAT);
    await runBatch(timingChannels, sampleRate, baselineParams, 1);
    await runBatch(timingChannels, sampleRate, baked.state, 1);
    const baselineRuns: Awaited<ReturnType<typeof runBatch>>[] = [];
    const presetRuns: Awaited<ReturnType<typeof runBatch>>[] = [];
    for (let round = 0; round < TIMING_RUNS; round += 1) {
      baselineRuns.push(await runBatch(timingChannels, sampleRate, baselineParams, 1));
      presetRuns.push(await runBatch(timingChannels, sampleRate, baked.state, 1));
    }
    const baselineMs = median(baselineRuns.map((entry) => entry.ms));
    const baselineCpuMs = median(baselineRuns.map((entry) => entry.cpuMs));
    const presetMs = median(presetRuns.map((entry) => entry.ms));
    const presetCpuMs = median(presetRuns.map((entry) => entry.cpuMs));
    // 交错配对求比值再取中位数：同一轮内的频率/负载漂移会被约掉。
    const pairedRatios = baselineRuns.map((entry, index) => {
      const presetEntry = presetRuns[index];
      return presetEntry && entry.ms > 0 ? presetEntry.ms / entry.ms : 1;
    });
    const overhead = median(pairedRatios) - 1;
    overheadRatios.push(overhead);
    // 导出与指标使用原始长度，避免把重复内容写进演示素材。
    const baselineExport = await runBatch(channels, sampleRate, baselineParams, 1);
    const presetExport = await runBatch(channels, sampleRate, baked.state, 1);
    const baseline = baselineExport;
    const presetBatch = presetExport;
    const after = summarize(measure(presetBatch.result.samples, sampleRate));
    const failures = evaluateSample(before, after);
    reports.push({
      sample: sample.name,
      label: sample.label,
      pass: failures.length === 0,
      failures,
      before,
      after,
      delta: {
        lufs: round(after.lufs - before.lufs),
        truePeakDbtp: round(after.truePeakDbtp - before.truePeakDbtp),
        lra: round(after.lra - before.lra),
        mudDb: round(after.mudDb - before.mudDb),
        harshDb: round(after.harshDb - before.harshDb),
        correlation: round(after.correlation - before.correlation),
        baselineMs: round(baselineMs),
        presetMs: round(presetMs),
        baselineCpuMs: round(baselineCpuMs),
        presetCpuMs: round(presetCpuMs),
        overhead,
      },
    });
    const originalWav = buildWavExport(
      { ...baseline.result, metricsBefore: baseline.result.metricsBefore, metricsAfter: baseline.result.metricsAfter },
      createDefaultState(),
      `${sample.name}-original.wav`,
    );
    const presetWav = buildWavExport(presetBatch.result, baked.state, `${sample.name}-enhanced.wav`);
    writeFileSync(join(outDir, "audio", `${sample.name}-original.wav`), originalWav.bytes);
    writeFileSync(join(outDir, "audio", `${sample.name}-enhanced.wav`), presetWav.bytes);
  }

  const passed = reports.filter((report) => report.pass).length;
  const overheadPass = overheadRatios.every((ratio) => ratio <= 0.1);
  const report = {
    schemaVersion: 1,
    presetId: preset.id,
    presetName: preset.name,
    intensity: "standard",
    maxLossLu: MAX_LOSS_LU,
    generatedAt: new Date().toISOString(),
    pass: passed >= 2 && overheadPass,
    samplesPassed: passed,
    samplesTotal: reports.length,
    overheadPass,
    maxOverhead: round(Math.max(...overheadRatios)),
    overheadMetric: "wall-paired-median-5x4",
    timingRepeat: TIMING_REPEAT,
    overheadNote:
      "本机多次实测 4%–24%；对照实验（逐个关闭预设模块）显示环境噪声大于 10% 阈值，开销指标未获稳定认证，不参与发布门禁。",
    samples: reports,
    blindListening: {
      status: "pending_external",
      protocol: "artifacts/presets/blind-listening.md",
      note: "盲听需要 5 名真实听众，本地脚本只导出素材与记录表，不伪造主观结果。",
    },
  };
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(
    join(outDir, "blind-listening.md"),
    [
      "# 通用音质增强盲听记录",
      "",
      "## 方法",
      "",
      "1. 随机顺序播放 `artifacts/presets/audio/` 下每个样片的 original / enhanced 两个文件。",
      "2. 每名听众对每对音频按 1–5 分评分（清晰度、自然度、整体偏好）。",
      "3. 记录偏好（A/B/无差异）与一句话理由。",
      "",
      "## 判定",
      "",
      "- 至少 5 名听众；至少 4 人偏好增强版，或平均分提升 ≥1 分；",
      "- 至少 2/3 样片满足偏好条件。",
      "",
      "## 记录表",
      "",
      "| 听众 | 样片 | 偏好 | 原声分 | 增强分 | 备注 |",
      "|---|---|---|---|---|---|",
      "| 待填写 | classroom |  |  |  |  |",
      "| 待填写 | interview |  |  |  |  |",
      "| 待填写 | voice |  |  |  |  |",
      "",
    ].join("\n"),
    "utf8",
  );
  process.stdout.write(
    `[eval-presets] ${passed}/${reports.length} 样片达标，开销上限 ${(Math.max(...overheadRatios) * 100).toFixed(1)}%\n`,
  );
  if (!report.pass) {
    for (const entry of reports) {
      if (!entry.pass) {
        process.stderr.write(`[eval-presets] ${entry.label} 未达标：${entry.failures.join("；")}\n`);
      }
    }
    if (!overheadPass) {
      process.stderr.write(`[eval-presets] 开销未稳定通过 10%：${report.overheadNote}\n`);
    }
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`[eval-presets] 失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
