import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recomputeT01, recomputeT12, recomputeT14 } from "./judges/index.mjs";
import { check } from "./verify.mjs";

const outputs = Array.from({ length: 8 }, (_, i) => `OUT0${i + 1}`);
export function requireOutputs(requirements, cells) {
  const groups = new Set(cells.map((c) => c.group));
  const missing = outputs.filter((id) => !requirements.outputs?.some((x) => x.id === id) || !groups.has(id));
  check(!missing.length, "缺少 " + missing.join("、"));
}

function fixture() {
  const version = "live-6.3-fixture-v1";
  return {
    fixture: true,
    version,
    exitCode: 0,
    sampleRateHz: 48000,
    records: [
      {
        id: "fixture-1",
        roundId: "round-1",
        durationSeconds: 1,
        sampleRateHz: 48000,
        sourceVersion: version,
        rawFiles: ["fixture.json"],
        rawSamples: [{ frameCount: 48000, startMonotonicNs: 0, endMonotonicNs: 400000000, sampleRateHz: 48000 }],
      },
    ],
    frames: [{ startFrame: 0, endFrame: 48000 }],
    parents: Array.from({ length: 36 }, (_, i) => ({ id: `F${String(i + 1).padStart(2, "0")}`, status: "PASS" })),
    cells: outputs.map((group) => ({ group })),
    playback: {
      marker: "current",
      firstFrame: 0,
      mutedPeak: 0,
      positions: ["9007199254740991", "9007199254740992", "9007199254740993"],
    },
  };
}

// 小夹具只验证判定器本身，不向正式矩阵贡献格、帧或时长。
function judgeFixture(data) {
  const result = recomputeT14(data);
  check(result.records.length === 1 && result.records[0].id === "fixture-1", "缺格");
  check(result.records[0].roundId === "round-1", "跨轮拼接");
  check(result.records[0].durationSeconds >= 1, "时长不足");
  requireOutputs({ outputs: outputs.map((id) => ({ id })) }, data.cells);
  const callback = recomputeT01({ profile: "P0", samples: data.records[0].rawSamples, discontinuities: [] });
  check(callback.pass, `T01 p99=${callback.statistics.p99} 超过 ${callback.thresholds.p99}`);
  const count = recomputeT12({
    startMonotonicNs: 0,
    endMonotonicNs: 1e9,
    requiredDurationSeconds: 1,
    expectedFrames: 48000,
    frameRanges: data.frames,
  });
  check(count.pass, `T12 帧数 ${count.actualFrames} / ${count.expectedFrames}`);
  const { marker, firstFrame, mutedPeak, positions } = data.playback;
  check(marker === "current", "OUT08 过期音频块");
  check(firstFrame === 0, "OUT08 起始缺帧");
  check(mutedPeak <= 10 ** (-90 / 20), "OUT08 静音被覆盖");
  check(
    positions.every((v, i) => BigInt(v) === 9007199254740991n + BigInt(i)),
    "OUT08 帧号回绕",
  );
  return { fixture: result.fixture, pass: result.pass };
}

const cases = [
  ["records are required", (d) => (d.records = [])],
  ["fixture version", (d) => (d.version = "old")],
  ["时长不足", (d) => (d.records[0].durationSeconds = 0.999)],
  ["跨轮拼接", (d) => (d.records[0].roundId = "round-2")],
  ["sample rate", (d) => (d.records[0].sampleRateHz = 44100)],
  ["raw source files", (d) => (d.records[0].rawFiles = [])],
  ["raw samples", (d) => (d.records[0].rawSamples = [])],
  ["average", (d) => (d.records[0].average = 0)],
  ["self-reported", (d) => (d.pass = true)],
  ["T01 p99=", (d) => d.records[0].rawSamples[0].endMonotonicNs++],
  ["T12 帧数", (d) => d.frames[0].endFrame--],
  ["stale", (d) => (d.records[0].sourceVersion = "old")],
  ["duplicate record id", (d) => d.records.push({ ...d.records[0] })],
  ["exit code", (d) => (d.exitCode = 1)],
  ["过期音频块", (d) => (d.playback.marker = "previous")],
  ["起始缺帧", (d) => d.playback.firstFrame++],
  ["静音被覆盖", (d) => (d.playback.mutedPeak = 1)],
  ["帧号回绕", (d) => (d.playback.positions[2] = "0")],
  ...outputs.map((id) => [id, (d) => (d.cells = d.cells.filter((c) => c.group !== id))]),
];

const script = fileURLToPath(import.meta.url);
export function selfTest() {
  const run = (data) =>
    spawnSync(process.execPath, [script], {
      encoding: "utf8",
      input: JSON.stringify(data),
      windowsHide: true,
      timeout: 10000,
    });
  const legal = run(fixture());
  check(
    legal.status === 0 && JSON.parse(legal.stdout).fixture && JSON.parse(legal.stdout).pass,
    "T14 合法 fixture 未通过 " + legal.stderr,
  );
  for (const [reason, mutate] of cases) {
    const data = fixture();
    mutate(data);
    const child = run(data);
    check(child.status === 3 && child.stderr.includes(reason), `T14 负例未按预期拒绝 ${reason} ${child.stderr}`);
  }
  return { fixture: true, rejected: cases.length };
}

if (process.argv[1] === script) {
  try {
    process.stdout.write(JSON.stringify(judgeFixture(JSON.parse(fs.readFileSync(0, "utf8")))));
  } catch (error) {
    process.stderr.write("INVALID_EVIDENCE " + error.message);
    process.exitCode = 3;
  }
}
