import fs from "node:fs";
import path from "node:path";
import { endianness } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { findLatestRun } from "./candidate.mjs";
import { plan } from "./dispatch.mjs";
import { hash, now, print, read, root, safe, sha, write } from "./io.mjs";
import { specHash } from "./matrix.mjs";
import { compareOutputs, delay, fixture, fixtureVersion, judge, seed } from "./k-p0-judge.mjs";
import { exePath, loadWasm, renderNative, renderWasm, variable, wasmPath } from "./k-p0-kernels.mjs";

const command = ["node", "scripts/live/k-p0.mjs", "--development"];
const layouts = [64, 128, 256, 512, 1024, [1, 127, 240, 17, 480, 513]];
const frozen = {
  kernels: ["rust", "wasm"],
  rates: [44100, 48000, 96000],
  channels: [1, 2],
  blocks: layouts,
  seconds: 60,
};

export function developmentOnly(manifest) {
  if (manifest.status !== "DEVELOPMENT" || manifest.candidateId !== null)
    throw Error("仅允许无候选的 DEVELOPMENT 运行");
}

export function groups(matrix, cells) {
  if (
    matrix.specHash !== specHash ||
    matrix.seed !== seed ||
    !isDeepStrictEqual(matrix.K, frozen) ||
    !isDeepStrictEqual(variable, layouts.at(-1))
  )
    throw Error("K 矩阵或种子不符");
  const selected = cells.filter((c) => c.group === "K" && c.graph === "P0");
  const byId = new Map(selected.map((c) => [c.cellId, c]));
  if (selected.length !== 72 || byId.size !== 72) throw Error("P0 必须恰好 72 个唯一格");
  const result = [];
  for (const rate of frozen.rates)
    for (const channels of frozen.channels) {
      const cases = [];
      for (const [face, client] of [
        ["W", "wasm"],
        ["N", "rust"],
      ])
        for (const block of layouts) {
          const period = [block].flat().join("-");
          const id = `K_T03_numeric_adapter_${face}_${client}_P0_seed${seed}_${channels}ch_${rate}_${period}_1`;
          const cell = byId.get(id);
          if (
            !cell ||
            cell.face !== face ||
            cell.client !== client ||
            cell.period !== period ||
            cell.rate !== rate ||
            cell.layout !== `${channels}ch` ||
            cell.seconds !== 60
          )
            throw Error(`冻结格不符 ${id}`);
          cases.push({ cell, layout: Array.isArray(block) ? "var" : period });
        }
      result.push({ rate, channels, cases });
    }
  return result;
}

function runGroup(group, context) {
  const { rate, channels, cases } = group;
  const { directory, identity, wasm, results } = context;
  const expectedFrames = rate * frozen.seconds;
  // 同组共用一份源 PCM，只保留两种内核各自的 64 帧基准。
  const input = fixture(expectedFrames, channels),
    inputHash = sha(input);
  const baselines = {};
  for (const { cell, layout } of cases) {
    const start = performance.now();
    const { face, cellId } = cell;
    const request = { rate, channels, layout };
    const record = {
      ...identity,
      ...cell,
      command,
      request,
      startedUtc: now(),
      expectedFrames: String(expectedFrames),
      inputHash,
      outputHash: null,
      points: face === "W" ? ["input", "processed", "main"] : ["main"],
      firstError: null,
    };
    try {
      const rendered =
        face === "W" ? renderWasm(wasm.create, input, request) : renderNative(directory, input, request, record);
      const { output, metadata, tapError } = rendered;
      record.outputHash ??= sha(output);
      record.actualFrames = metadata.frames;
      record.sampleCount = output.length;
      record.metadata = metadata;
      Object.assign(record, judge(input, channels, output, metadata, tapError));
      if (layout === "64") baselines[face] = { output, cellId };
      record.comparisons = [];
      for (const ref of face === "W" ? [face] : [face, "W"]) {
        const baseline = baselines[ref];
        if (baseline?.cellId === cellId) continue;
        const point = ref === face ? "blockInvariant" : "crossKernel";
        const error = baseline
          ? compareOutputs(baseline.output, output, point)
          : { point, frame: null, reason: "缺少基准" };
        record.comparisons.push({ point, reference: baseline?.cellId, firstError: error });
        record.firstError ??= error;
      }
      if (sha(input) !== inputHash) throw Error("源 PCM 发生变化");
    } catch (error) {
      record.error = String(error);
      record.firstError ??= { point: "execution", frame: null, reason: record.error };
    }
    const failed = !!record.firstError;
    record.status = failed ? "FAIL" : "DIAGNOSTIC";
    record.exitCode = Number(failed);
    record.endedUtc = now();
    record.elapsedMonotonicMs = performance.now() - start;
    write(safe(directory, cellId + ".json"), record);
    results.push({
      cellId,
      status: record.status,
      firstError: record.firstError,
      inputHash,
      outputHash: record.outputHash,
    });
  }
}

async function main() {
  if (!isDeepStrictEqual(process.argv.slice(2), ["--development"])) throw Error(command.join(" "));
  if (process.version !== "v22.19.0" || endianness() !== "LE" || path.relative(root, process.cwd()) !== "")
    throw Error("请从项目根目录使用小端 Node 22.19.0");
  if (hash(path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md")) !== specHash) throw Error("规范已变化");
  const run = findLatestRun();
  developmentOnly(run.manifest);
  const batches = groups(read(safe(run.directory, "matrix.json")), plan(run, "adapter"));
  const { runId, matrixHash, budgetHash, cellsHash } = run.manifest;
  const identity = {
    runId,
    candidateId: null,
    official: false,
    scope: "F02 T03 K P0 offline development",
    source: "fixture",
    specHash,
    matrixHash,
    budgetHash,
    cellsHash,
    fixtureVersion,
    seed,
    expectedLatencyFrames: delay,
  };
  const directory = fs.mkdtempSync(safe(run.directory, "review/k-p0-"));
  const start = performance.now(),
    results = [];
  const report = {
    ...identity,
    command,
    node: process.version,
    startedUtc: now(),
    attempt: path.relative(run.directory, directory).replaceAll("\\", "/"),
  };
  write(path.join(directory, "START.json"), report);
  try {
    const wasm = await loadWasm();
    report.hashes = Object.fromEntries(
      [
        exePath,
        wasmPath,
        "src/core/live/kernel.ts",
        "scripts/live/k-p0.mjs",
        "scripts/live/k-p0-judge.mjs",
        "scripts/live/k-p0-kernels.mjs",
      ].map((file) => [file, hash(safe(root, file))]),
    );
    if (wasm.sha256 !== report.hashes[wasmPath]) throw Error("WASM 构建发生变化");
    for (const batch of batches) {
      developmentOnly(read(safe(run.directory, "manifest.json")));
      runGroup(batch, { directory, identity, wasm, results });
      print({ completed: results.length, total: 72, rate: batch.rate, channels: batch.channels });
    }
    for (const [file, digest] of Object.entries(report.hashes))
      if (hash(safe(root, file)) !== digest) throw Error(`运行期间变更 ${file}`);
    const current = findLatestRun();
    developmentOnly(current.manifest);
    if (!isDeepStrictEqual(current.manifest, run.manifest)) throw Error("运行清单已变化");
  } catch (error) {
    report.error = String(error);
  }
  const failed = results.filter((r) => r.firstError);
  const exitCode = report.error || results.length !== 72 ? 2 : Number(failed.length > 0);
  Object.assign(report, {
    status: exitCode === 2 ? "BLOCKED" : exitCode ? "FAIL" : "DIAGNOSTIC",
    exitCode,
    completed: results.length,
    failed: failed.length,
    firstFailure: failed[0] ?? null,
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - start,
  });
  write(path.join(directory, "result.json"), { ...report, results });
  print(report);
  process.exitCode = exitCode;
}

if (process.argv[1] && path.relative(process.argv[1], import.meta.filename) === "")
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  });
