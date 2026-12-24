import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hash, read, root, runs, safe, sha } from "./io.mjs";

export const fixture = "tests/fixtures/input/classroom.wav";
const budget = "config/performance-budget.json";
export const protocol = {
  version: 1,
  status: "DEVELOPMENT",
  formal: false,
  test: "T13",
  requirementIds: ["F36"],
  source: "fixture",
  fixture,
  fixtureHash: "02f6fc9f0b6a42618f8da87d0c36dc6a59b8e7f596b61bfb1677ad077340e17d",
  preset: "general-enhance",
  intensity: "standard",
  renderer: "processProduct",
  sampleRate: 48000,
  channels: 2,
  repetitions: 4,
  frames: 192000,
  format: "planar-f32le",
  clock: "process.hrtime.bigint/ns",
  warmupPairs: 2,
  measuredPairs: 5,
};

export function context() {
  const latest = read(safe(runs, "latest.json"));
  const dir = safe(runs, latest.runId);
  const file = safe(dir, "manifest.json");
  assert.equal(hash(file), latest.manifestHash, "运行清单摘要不符");
  const { runId, candidateId, specHash, matrixHash, budgetHash, machine } = read(file);
  assert.equal(runId, latest.runId);
  assert.equal(candidateId, latest.candidateId);
  assert.equal(hash(safe(root, fixture)), protocol.fixtureHash, "固定夹具已变化");
  const fileBudget = safe(root, budget);
  const { maxPresetOverheadRatio } = read(fileBudget);
  assert.equal(maxPresetOverheadRatio, 0.1, "T13 预算不符");
  return {
    review: safe(dir, "review"),
    identity: {
      ...latest,
      specHash,
      matrixHash,
      budgetHash,
      machineFingerprint: machine.fingerprint,
      performanceBudgetHash: hash(fileBudget),
      maxPresetOverheadRatio,
    },
  };
}

export function schedule() {
  const { warmupPairs, measuredPairs } = protocol;
  return Array.from({ length: warmupPairs + measuredPairs }, (_, i) => {
    const warmup = i < warmupPairs;
    const round = i + 1 - (warmup ? 0 : warmupPairs);
    const order = i % 2 ? ["preset", "direct"] : ["direct", "preset"];
    return order.map((mode) => ({ warmup, round, mode }));
  }).flat();
}

const digest = (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);

// 只用原始时钟差复算，不读取采集器的结论或预先计算的比值。
export function evaluate(raw) {
  assert.deepEqual(raw.protocol, protocol, "协议或固定夹具不匹配");
  const limit = raw.identity.maxPresetOverheadRatio;
  assert.equal(limit, 0.1, "预算不符");
  const plan = schedule();
  assert.equal(raw.samples.length, plan.length, "轮数不完整");
  assert.ok(digest(raw.inputHash) && digest(raw.paramsHash), "缺少输入或参数摘要");
  const durations = { direct: [], preset: [] };
  let last = 0n;
  for (const [i, expected] of plan.entries()) {
    const s = raw.samples[i];
    const label = `样本 ${i + 1}`;
    assert.deepEqual(s.slot, expected, `${label} 交错顺序不符`);
    assert.equal(s.inputHash, raw.inputHash, `${label} 输入变化`);
    assert.equal(s.paramsHash, raw.paramsHash, `${label} 参数不一致`);
    assert.equal(s.frames, protocol.frames, `${label} 帧数不符`);
    assert.equal(s.sampleRate, protocol.sampleRate, `${label} 采样率不符`);
    assert.ok(digest(s.outputHash) && s.outputHash !== raw.inputHash, `${label} 缺少有效输出`);
    assert.equal(s.outputHash, raw.samples[0].outputHash, `${label} PCM 不一致`);
    assert.ok(digest(s.resultHash), `${label} 缺少结果摘要`);
    assert.equal(s.resultHash, raw.samples[0].resultHash, `${label} 处理结果不一致`);
    for (const ns of [s.startNs, s.endNs]) {
      assert.ok(typeof ns === "string" && /^[1-9]\d{0,19}$/.test(ns), `${label} 时间戳无效`);
    }
    const start = BigInt(s.startNs),
      end = BigInt(s.endNs);
    assert.ok(start >= last && end > start && end - start <= BigInt(Number.MAX_SAFE_INTEGER), `${label} 计时无效`);
    last = end;
    if (!expected.warmup) durations[expected.mode].push(Number(end - start));
  }
  const median = (times) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
  const direct = median(durations.direct),
    preset = median(durations.preset);
  // 先作整数差，恰好 10% 时避免除法后减一引入舍入误差。
  const ratio = (preset - direct) / direct;
  return {
    status: protocol.status,
    formal: false,
    sampleCount: plan.length,
    measuredPerMode: protocol.measuredPairs,
    directMedianNs: direct,
    presetMedianNs: preset,
    formula: "(presetMedianNs-directMedianNs)/directMedianNs",
    ratio,
    maxPresetOverheadRatio: limit,
    withinBudget: ratio <= limit,
    exitCode: ratio <= limit ? 0 : 1,
  };
}

export function recompute(directory, identity) {
  const rawFile = safe(directory, "raw.json");
  const raw = read(rawFile);
  assert.deepEqual(raw.identity, identity, "运行或预算不匹配");
  const result = evaluate(raw);
  assert.equal(hash(safe(directory, "params.json")), raw.paramsHash, "参数文件不符");
  const verifyPcm = (name, expected) => {
    const bytes = fs.readFileSync(safe(directory, name));
    assert.equal(bytes.length, protocol.channels * protocol.frames * 4, `${name} 长度不符`);
    assert.equal(sha(bytes), expected, `${name} 摘要不符`);
  };
  verifyPcm("input.f32", raw.inputHash);
  raw.samples.forEach((s, i) => {
    verifyPcm(`${i}.f32`, s.outputHash);
    assert.equal(hash(safe(directory, `${i}.json`)), s.resultHash, `样本 ${i + 1} 结果摘要不符`);
  });
  return { ...result, rawHash: hash(rawFile), directory: path.basename(directory) };
}
