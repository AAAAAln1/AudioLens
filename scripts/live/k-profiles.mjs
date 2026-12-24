import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { tmpdir, endianness } from "node:os";
import { root, read, hash, sha, now, write, print, localTools, safe } from "./io.mjs";
import { findLatestRun } from "./candidate.mjs";
import { fixture, patch, pairs, probe, judge, compare, latency, seed } from "./k-profiles-judge.mjs";

export function nativeRender({ native }, { rate, graph, channels, blocks }, input) {
  const frames = input.length / channels;
  const packet = new Float32Array(5 + input.length + 2 * (frames + latency));
  packet.set([Number(graph[1]), rate, channels, blocks.length === 1 ? blocks[0] : 0, frames]);
  packet.set(input, 5);
  const meta = JSON.parse(native(packet));
  return { meta, output: packet.subarray(5 + input.length) };
}

export function wasmRender({ module, Mixer, prepare, defaults }, { rate, graph, channels, blocks }, input) {
  const mixer = new Mixer(module, rate);
  const params = patch(graph);
  mixer.mask = 1;
  assert.ok(mixer.set(0, prepare({ ...defaults(), ...params }, rate)));
  const strip = mixer.strips[0].dsp,
    bus = mixer.buses[0];
  const delay = strip.api.latency() + bus.api.latency();
  assert.equal(delay, latency);
  const frames = input.length / channels;
  const output = new Float32Array((frames + delay) * 2);
  const planes = Array.from({ length: channels }, () => new Float32Array(1024));
  const sources = [planes];
  let at = 0,
    sequence = 0,
    calls = 0,
    last = 0;
  // 只接通第 0 路，保留 W Mixer 自己的单转双、自动音量、发送和总线保护。
  while (at < frames + delay) {
    const drain = at === frames;
    const n = drain ? delay : Math.min(blocks[calls++ % blocks.length], frames - at);
    for (let c = 0; c < channels; c++)
      for (let i = 0; i < n; i++) planes[c][i] = drain ? 0 : input[(at + i) * channels + c];
    if (!mixer.process(sources, n)) throw Error(`W Mixer 拒绝帧 ${at}`);
    for (let c = 0; c < 2; c++)
      for (let i = 0; i < n; i++) {
        const x = planes[c % channels][i];
        if (strip.planes[c][i] !== (Number.isFinite(x) ? x : 0)) throw Error(`输入测点 ${at + i} ch${c}`);
        output[2 * (at + i) + c] = bus.planes[c + 4][i];
      }
    if (!drain) {
      last = n;
      sequence = (sequence * 31 + n) >>> 0;
    }
    at += n;
  }
  assert.equal(bus.api.fault_count(bus.handle), 0n);
  const invalid = Number(strip.api.fault_count(strip.handle));
  return {
    output,
    meta: { frames: String(at - delay), latency: delay, calls, sequence, last, invalid, patch: params },
  };
}

function runPair(k, request, input, baseline, report) {
  const inputHash = sha(input);
  const rows = [];
  let reference;
  for (const cell of request.cases) {
    const start = performance.now();
    const row = {
      ...cell,
      runId: report.runId,
      candidateId: null,
      specHash: report.specHash,
      matrixHash: report.matrixHash,
      budgetHash: report.budgetHash,
      startedUtc: now(),
      inputHash,
      expectedFrames: String(cell.rate * 60),
      official: false,
      status: "DIAGNOSTIC",
      exitCode: 0,
    };
    rows.push(row);
    try {
      const render = (x) => (cell.face === "N" ? nativeRender : wasmRender)(k, request, x);
      const result = render(input);
      row.metadata = result.meta;
      row.actualFrames = result.meta.frames;
      row.sampleCount = result.output.length;
      row.outputHash = sha(result.output);
      assert.equal(sha(input), inputHash);
      row.metrics = judge(result, request);
      row.probe = probe(render, request.channels);
      if (request.blocks[0] === 64) baseline[cell.face] = row.outputHash;
      row.blockReferenceHash = baseline[cell.face];
      assert.equal(row.outputHash, row.blockReferenceHash, "分块改变节目输出");
      if (cell.face === "N") reference = result.output;
      else {
        assert.ok(reference, "缺少对应原生格");
        row.nativeCellId = rows[0].cellId;
        row.crossKernel = compare(reference, result.output, cell.rate);
        assert.ok(row.crossKernel.within, "跨内核残差或增益差超限");
      }
    } catch (error) {
      row.error = String(error).slice(0, 1200);
      row.status = "FAIL";
      row.exitCode = 1;
    }
    row.endedUtc = now();
    row.elapsedMonotonicMs = performance.now() - start;
    report.results.push(row);
  }
  return rows;
}

const spec = "../AudioLens_Live_全功能开发与验收规范.md";
const matrix = "tests/live/matrix.v1.json";
function fingerprints(base = root) {
  const files = [
    spec,
    matrix,
    "config/live-budget.v1.json",
    "contracts/live/parameters.v1.json",
    "package.json",
    "contracts/live/presets.v1.json",
    "native/rust-toolchain.toml",
    "native/Cargo.lock",
    "native/Cargo.toml",
    "native/cli/Cargo.toml",
    "native/engine/Cargo.toml",
    "native/dsp/Cargo.toml",
    "native/engine/examples/k_profiles.rs",
    "src/core/dsp/biquad.ts",
    "src/core/errors.ts",
    "scripts/live/io.mjs",
    "scripts/live/matrix.mjs",
    ...["mix", "kernel", "parameters"].map((n) => `src/core/live/${n}.ts`),
    ...["", "-build", "-judge"].map((n) => `scripts/live/k-profiles${n}.mjs`),
  ];
  // Cargo 解析整个主工作区。CLI 加入后，隔离副本也必须包括其清单和源文件。
  for (const dir of ["native/engine/src", "native/dsp/src", "native/cli/src"])
    for (const name of fs.readdirSync(path.resolve(base, dir), { recursive: true }))
      if (name.endsWith(".rs")) files.push(path.join(dir, name));
  return Object.fromEntries(files.map((f) => [f, hash(path.resolve(base, f))]));
}

// 共享工作区可能同时开发其他图。只复制编译输入，前后校验临时快照，记录原树漂移。
function snapshot(directory, hashes) {
  const base = path.join(directory, "AudioLens");
  for (const file of Object.keys(hashes)) {
    const dest = path.resolve(base, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.resolve(root, file), dest, fs.constants.COPYFILE_EXCL);
  }
  assert.deepEqual(fingerprints(base), hashes, "复制过程中源码发生变化");
  assert.deepEqual(fingerprints(), hashes, "快照与初始源码不一致");
  return base;
}

async function main() {
  assert.deepEqual(process.argv.slice(2), ["--development"]);
  assert.ok(
    process.version === "v22.19.0" && endianness() === "LE" && path.relative(root, process.cwd()) === "",
    "请在项目根目录使用 Node 22.19.0",
  );
  const { directory: run, manifest } = findLatestRun();
  assert.equal(manifest.status, "DEVELOPMENT");
  assert.equal(manifest.candidateId, null);
  const directory = fs.mkdtempSync(safe(run, "review/k-profiles-"));
  const work = fs.mkdtempSync(path.join(tmpdir(), "audiolens-kp-"));
  print({ directory });
  const start = performance.now();
  const report = {
    runId: manifest.runId,
    specHash: manifest.specHash,
    matrixHash: manifest.matrixHash,
    budgetHash: manifest.budgetHash,
    startedUtc: now(),
    command: process.argv,
    node: process.version,
    source: "fixture",
    seed,
    fixtureVersion: 1,
    checks: {
      residualDbfsMax: -85,
      gainDeltaDbMax: 0.25,
      windowMs: 100,
      diagnosticSpreadDbMinExclusive: 0.3,
      markerMarginDbMinExclusive: 6,
      latencyFrames: latency,
    },
    official: false,
    candidateId: null,
    scope: "K T03 P1/P2 offline development",
    pending: ["生产频谱与完整仪表", "独立参考复算", "逐节点曲线、动态与真峰", "物理路径"],
    build: [],
    results: [],
  };
  try {
    report.hashes = fingerprints();
    const base = snapshot(work, report.hashes);
    const { build, production } = await import(
      pathToFileURL(path.join(base, "scripts/live/k-profiles-build.mjs")).href
    );
    const requests = pairs(fs.readFileSync(path.resolve(base, spec), "utf8"), read(path.join(base, matrix)));
    const k = { ...(await production()), ...build(work, report.build, localTools()) };
    report.binaries = k.hashes;
    assert.equal(report.binaries.wasm, read(path.join(root, "config/live-dsp.json")).sha256, "与网页发布内核不一致");
    write(path.join(directory, "START.json"), report);
    let input, baseline;
    for (const request of requests) {
      const { graph, rate, channels, blocks } = request;
      if (blocks[0] === 64) {
        input = fixture(rate, channels);
        baseline = {};
      }
      const rows = runPair(k, request, input, baseline, report);
      for (const row of rows) {
        write(path.join(directory, row.cellId + ".json"), row);
        if (row.error) process.stderr.write(`${row.cellId} ${row.error}\n`);
      }
      if (blocks.length > 1) print({ graph, rate, channels, completed: report.results.length });
    }
    assert.deepEqual(fingerprints(base), report.hashes, "运行期间快照发生变化");
    const current = fingerprints();
    report.workspaceChanges = [...new Set([...Object.keys(current), ...Object.keys(report.hashes)])].filter(
      (f) => current[f] !== report.hashes[f],
    );
    assert.ok(
      !report.workspaceChanges.some((f) => [spec, matrix, "config/live-budget.v1.json"].includes(f)),
      "冻结文件发生变化",
    );
    assert.equal(report.results.length, 144);
  } catch (error) {
    report.error = String(error);
  }
  const failed = report.results.filter((r) => r.exitCode !== 0).length;
  const exitCode = report.error ? 2 : Number(failed > 0);
  const summary = {
    status: exitCode === 2 ? "BLOCKED" : failed ? "FAIL" : "DIAGNOSTIC",
    exitCode,
    completed: report.results.length,
    failed,
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - start,
  };
  write(path.join(directory, "result.json"), { ...report, ...summary });
  print({ ...summary, directory, workspaceChanges: report.workspaceChanges, error: report.error });
  process.exitCode = exitCode;
}
if (process.argv[1] && path.relative(process.argv[1], import.meta.filename) === "") await main();
