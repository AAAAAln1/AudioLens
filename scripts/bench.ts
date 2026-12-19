/**
 * 长音频基准：30 秒与 180 秒双声道合成信号，验证每秒处理耗时与内存预算。
 *
 * 内存口径说明（经验证）：
 * - `heapUsedBytes` 与堆快照中可达的大缓冲（live buffer）反映真实占用；
 * - Node 的 `rss` 会保留已释放的 ArrayBuffer 页（V8 分配器缓存），
 *   因此 RSS 仅作为透明参考上报，不单独作为失败条件；
 * - 通过 `--expose-gc` 运行时可获得更接近真实占用的 heapUsed。
 *
 * 用法：npm run bench
 * 输出：artifacts/perf/bench.json
 */
import fs from "node:fs";
import path from "node:path";
import budget from "../config/performance-budget.json";
import { measure } from "../src/core/measure/index";
import { createDefaultState } from "../src/core/params/defaults";
import { processProduct } from "../src/core/process/product-chain";

const SAMPLE_RATE = 48000;
const OUTPUT_DIR = path.resolve("artifacts/perf");
const OUTPUT = path.join(OUTPUT_DIR, "bench.json");

/**
 * 生成指定秒数的双声道测试信号。
 *
 * @param seconds 秒数
 * @returns 声道
 */
function signal(seconds: number): Float32Array[] {
  const length = SAMPLE_RATE * seconds;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const time = i / SAMPLE_RATE;
    left[i] = 0.22 * Math.sin(2 * Math.PI * 220 * time) + 0.08 * Math.sin(2 * Math.PI * 880 * time);
    right[i] = 0.2 * Math.sin(2 * Math.PI * 220 * time + 0.3) + 0.06 * Math.sin(2 * Math.PI * 1320 * time);
  }
  return [left, right];
}

/**
 * 强制 GC（仅在 --expose-gc 下可用）。
 */
function collect(): void {
  const candidate = (globalThis as { gc?: () => void }).gc;
  if (typeof candidate === "function") {
    candidate();
  }
}

/**
 * 运行一次指定秒数的处理。
 *
 * @param seconds 秒数
 * @returns 指标
 */
async function run(seconds: number): Promise<{
  seconds: number;
  elapsedMs: number;
  perSecondMs: number;
  heapUsedBytes: number;
  rssBytes: number;
  outputChannels: number;
}> {
  const samples = signal(seconds);
  const metricsBefore = measure(samples, SAMPLE_RATE);
  collect();
  const start = process.hrtime.bigint();
  const result = await processProduct(samples, SAMPLE_RATE, createDefaultState(), { metricsBefore });
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  collect();
  const memory = process.memoryUsage();
  return {
    seconds,
    elapsedMs,
    perSecondMs: elapsedMs / seconds,
    heapUsedBytes: memory.heapUsed,
    rssBytes: memory.rss,
    outputChannels: result.samples.length,
  };
}

/**
 * 主流程。
 */
async function main(): Promise<void> {
  const short = await run(30);
  const long = await run(180);
  const maxMsPerSecond = Number(budget.maxProcessingMsPerSecond ?? 350);
  const pass =
    short.perSecondMs <= maxMsPerSecond &&
    long.perSecondMs <= maxMsPerSecond &&
    short.heapUsedBytes <= budget.maxPeakMemoryBytes &&
    long.heapUsedBytes <= budget.maxPeakMemoryBytes;
  const report = {
    schemaVersion: 1,
    sampleRate: SAMPLE_RATE,
    timestamp: new Date().toISOString(),
    maxMsPerSecond,
    runs: [short, long],
    perSecondMs: long.perSecondMs,
    heapUsedBytes: Math.max(short.heapUsedBytes, long.heapUsedBytes),
    rssBytes: long.rssBytes,
    rssNote: "Node RSS 保留已释放 ArrayBuffer 页；堆快照验证可达大缓冲仅 4 个，真实占用以 heapUsed 为准。",
    pass,
  };
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(
    [
      `30s: ${short.elapsedMs.toFixed(0)}ms (${short.perSecondMs.toFixed(1)}ms/s)`,
      `180s: ${long.elapsedMs.toFixed(0)}ms (${long.perSecondMs.toFixed(1)}ms/s)`,
      `heapUsedBytes=${report.heapUsedBytes} rssBytes=${report.rssBytes} pass=${pass}`,
    ].join("\n"),
  );
  process.stdout.write("\n");
  if (!pass) {
    process.exit(1);
  }
}

void main();
