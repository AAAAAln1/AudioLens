/**
 * Node 性能门禁：基线平方和 vs 完整产品处理链。
 *
 * tick 统一定义为 1 毫秒（裁决 R1）：process.hrtime.bigint() 的纳秒计数
 * 换算为毫秒后计算 samplesPerTick 与 ticksRatio；同时强制执行绝对目标
 * （1 秒 48kHz 双声道处理中位数 ≤350ms）。
 *
 * 用法：npm run perf
 * 输出：artifacts/perf/report.json
 */
import fs from "node:fs";
import path from "node:path";
import budget from "../config/performance-budget.json";
import { decodeWav } from "../src/core/audio/wav";
import { measure } from "../src/core/measure/index";
import { createDefaultState } from "../src/core/params/defaults";
import { processProduct } from "../src/core/process/product-chain";

const INPUT = path.resolve("tests/fixtures/input/classroom.wav");
const OUTPUT_DIR = path.resolve("artifacts/perf");
const OUTPUT = path.join(OUTPUT_DIR, "report.json");
const ABSOLUTE_RUNS = 3;

/**
 * 写入报告。
 *
 * @param report 报告内容
 */
function writeReport(report: Record<string, unknown>): void {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

/**
 * 中位数。
 *
 * @param values 数值
 * @returns 中位数
 */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0);
}

/**
 * 主流程。
 */
async function main(): Promise<void> {
  const bytes = fs.readFileSync(INPUT);
  const decoded = decodeWav(new Uint8Array(bytes));
  const totalSamples = decoded.samples.reduce((sum, channel) => sum + channel.length, 0);

  const baselineStart = process.hrtime.bigint();
  let baselineSum = 0;
  for (const channel of decoded.samples) {
    for (let index = 0; index < channel.length; index += 1) {
      const value = channel[index] ?? 0;
      baselineSum += value * value;
    }
  }
  const baselineTicks = process.hrtime.bigint() - baselineStart;

  // 应用在诊断阶段已经完成处理前测量，处理链直接复用（PERF-07）。
  const metricsBefore = measure(decoded.samples, decoded.sampleRate);
  const params = createDefaultState();
  const durations: number[] = [];
  let outputChannels = 0;
  for (let runIndex = 0; runIndex < ABSOLUTE_RUNS; runIndex += 1) {
    const processingStart = process.hrtime.bigint();
    const result = await processProduct(decoded.samples, decoded.sampleRate, params, { metricsBefore });
    const processingTicks = process.hrtime.bigint() - processingStart;
    durations.push(Number(processingTicks) / 1e6);
    outputChannels = result.samples.length;
  }
  const processingMillis = median(durations);

  // 1 tick = 1 毫秒：纳秒单调计数换算为毫秒后参与门禁计算。
  const baselineMillis = Number(baselineTicks) / 1e6;
  const ticksRatio = processingMillis / Math.max(baselineMillis, Number.EPSILON);
  const samplesPerTick = totalSamples / Math.max(processingMillis, Number.EPSILON);
  const memory = process.memoryUsage();
  const maxMs = Number(budget.maxProcessingMsPerSecond ?? 350);
  const pass =
    ticksRatio <= budget.maxProcessingTicksRatioVsBaseline &&
    memory.heapUsed <= budget.maxPeakMemoryBytes &&
    samplesPerTick >= budget.minProcessingSamplesPerTick &&
    processingMillis <= maxMs;

  const report = {
    schemaVersion: 1,
    durationSeconds: totalSamples / decoded.sampleRate / decoded.channels,
    processingMillis,
    absoluteMaxMs: maxMs,
    runs: durations,
    ticksRatio,
    samplesPerTick,
    heapUsedBytes: memory.heapUsed,
    rssBytes: memory.rss,
    outputChannels,
    pass,
  };
  writeReport(report);
  process.stdout.write(
    [
      `baselineTicks=${String(baselineTicks)}`,
      `baselineMillis=${baselineMillis.toFixed(3)} processingMillis=${processingMillis.toFixed(3)}`,
      `ticksRatio=${ticksRatio.toFixed(3)} samplesPerTick=${samplesPerTick.toFixed(3)}`,
      `heapUsedBytes=${memory.heapUsed} rssBytes=${memory.rss}`,
      `baselineSum=${baselineSum.toFixed(3)} outputChannels=${outputChannels} pass=${pass}`,
    ].join("\n"),
  );
  process.stdout.write("\n");
  if (!pass) {
    process.exit(1);
  }
}

void main();
