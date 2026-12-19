import { ok, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { useAgent } from "../src/app/useAgent";
import { loudnessMetric } from "../src/core/agent/loudness";
import { decodeWav } from "../src/core/audio/wav";
import { encodeWav } from "../src/core/audio/wav-encode";
import { measure } from "../src/core/measure/index";
import { createDefaultState } from "../src/core/params/defaults";
import { processProduct } from "../src/core/process/product-chain";

function ffmpeg(args: string[], input?: Uint8Array) {
  const result = spawnSync("ffmpeg", ["-nostdin", "-hide_banner", ...args], {
    input,
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("FFmpeg 执行失败，请检查 AAC、libmp3lame 和 ebur128 支持");
  return result;
}

function decodedMetrics(data: Uint8Array, codec: string, format: string) {
  const compressed = ffmpeg(
    ["-v", "error", "-i", "pipe:0", "-c:a", codec, "-b:a", "192k", "-f", format, "pipe:1"],
    data,
  );
  const decoded = ffmpeg(
    ["-i", "pipe:0", "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"],
    compressed.stdout,
  );
  const summary = decoded.stderr.toString().split("Summary:").at(-1)!;
  const lufs = Number(summary.match(/I:\s*([-\d.]+)\s+LUFS/)?.[1]);
  const truePeakDbtp = Number(summary.match(/Peak:\s*([-\d.]+)\s+dBFS/)?.[1]);
  ok([lufs, truePeakDbtp].every(Number.isFinite), "未获得解码后完整的响度和真峰值");
  return { codec, format, kbps: 192, lufs, truePeakDbtp };
}

async function checkSource(source: string, peakOnly: boolean) {
  const { samples, sampleRate } = decodeWav(readFileSync(source));
  const metricsBefore = measure(samples, sampleRate);
  const initial = createDefaultState();
  let current = initial;
  let pcm: Uint8Array | undefined;
  const agent = useAgent({
    chain: "product",
    getMeasurement: () => metricsBefore,
    getParams: () => current,
    getResultFingerprint: () => null,
    restoreParams: (previous) => {
      current = previous;
    },
    applyParams: async (state) => {
      current = state;
      const result = await processProduct(samples, sampleRate, state, { metricsBefore });
      pcm = encodeWav(result.samples, { sampleRate, bitDepth: 32 });
      return result;
    },
  });
  await agent.submit(peakOnly ? "为流媒体转码预留真峰值余量" : "对齐流媒体 -14 LUFS 并预留真峰值余量");
  strictEqual(agent.goal.value?.skillId, "codec-headroom");
  const goal = agent.goal.value!;
  if (peakOnly) strictEqual(goal.target.lufsMin, metricsBefore.lufs);
  else strictEqual(goal.target.lufs, -14);
  strictEqual(current["loudness.preserveInput"]?.value, peakOnly);
  const tx = agent.transactions.value[0];
  ok(pcm);
  ok(tx?.evaluation);
  ok(tx.evaluation.guardrails.length && tx.evaluation.guardrails.every((rule) => rule.passed));
  const decoded = [decodedMetrics(pcm, "aac", "adts"), decodedMetrics(pcm, "libmp3lame", "mp3")].map((m) => ({
    ...m,
    peakPass: m.truePeakDbtp <= goal.target.truePeakDbtp!,
    loudnessPass: loudnessMetric(goal, metricsBefore.lufs, m.lufs)?.passed ?? false,
  }));
  agent.undo(tx.transactionId);
  strictEqual(agent.transactions.value[0]?.undoAvailable, false);
  return {
    source,
    sampleRate,
    target: goal.target,
    tolerance: goal.tolerance,
    pcmQuality: tx.evaluation.success,
    pcmMetrics: tx.evaluation.metrics,
    decoded,
  };
}

const version = ffmpeg(["-version"]).stdout.toString().split(/\s+/)[2];
const checks = [];
for (const source of ["tests/fixtures/input/classroom.wav", "tests/fixtures/input/melodic.wav"]) {
  checks.push(await checkSource(source, false), await checkSource(source, true));
}
const outputs = checks.flatMap(({ decoded }) => decoded);
const peakPass = outputs.every((m) => m.peakPass);
const loudnessPass = outputs.every((m) => m.loudnessPass);
const report = { generatedAt: new Date().toISOString(), version, peakPass, loudnessPass, checks };
if (!process.argv.includes("--stdout-only")) {
  mkdirSync("artifacts/agent", { recursive: true });
  writeFileSync("artifacts/agent/codec-check.json", JSON.stringify(report, null, 2) + "\n");
}
process.stdout.write(JSON.stringify(report) + "\n");
if (!peakPass || (!loudnessPass && process.argv.includes("--strict-quality"))) process.exitCode = 1;
