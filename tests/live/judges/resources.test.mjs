import assert from "node:assert/strict";
import test from "node:test";
import matrix from "../matrix.v1.json" with { type: "json" };
import { expand } from "../../../scripts/live/matrix.mjs";
import { EvidenceError } from "../../../scripts/live/judges/errors.mjs";
import { recomputeResources } from "../../../scripts/live/judges/resources.mjs";
import { recomputeCapture } from "../../../scripts/live/measurement.mjs";

const cells = expand({ matrix, requirements: { features: [], outputs: [] } });
const find = (face, graph, input = "wired") =>
  cells.find((c) => c.face === face && c.graph === graph && c.input === input);
const mib = 1048576;
const p1 = find("N", "P1");

// 仅在内存构造采样，不接触正式证据目录。用独立的累计计数序列校验差分。
function fixture(cell, customize = () => {}) {
  const native = cell.face !== "W";
  const snapshot = (pid, second) => ({
    pid,
    cpuTimeNs: 9e9 + second * (pid === 7 ? 5e8 : 1e9),
    privateCommitBytes: 100 * mib,
    workingSetBytes: 80 * mib,
    rssBytes: 70 * mib,
    handles: 50,
    threads: 5,
  });
  const processes = (second) => (native ? [snapshot(7, second), snapshot(8, second)] : [snapshot(8, second)]);
  return {
    cellId: cell.cellId,
    mode: "physical",
    profile: cell.graph,
    sampleRateHz: cell.rate,
    startMonotonicNs: 123,
    endMonotonicNs: 123 + cell.seconds * 1e9,
    ...(native ? { enginePid: 7 } : {}),
    initialProcesses: processes(0),
    ...(cell.graph === "P4" ? { emptyHostProcesses: [{ pid: 1, privateCommitBytes: 64 * mib }] } : {}),
    samples: Array.from({ length: cell.seconds }, (_, i) => {
      const second = i + 1;
      const sample = {
        monotonicNs: 123 + second * 1e9,
        processes: processes(second),
        windowState: "open",
        gpuPercent: 12.5,
        jsHeapBytes: mib,
        wasmPages: 3,
        queueBytes: 99,
        gcMs: 0.25,
      };
      customize(sample, second);
      return sample;
    }),
  };
}

function invalid(raw, cell = p1) {
  assert.throws(
    () => recomputeResources(raw, cell),
    (e) => e instanceof EvidenceError && e.code === "INVALID_EVIDENCE",
  );
}

test("拒绝声明替代原始值、缺样、错格、非整数、冲突 PID 及预热期坏数据", () => {
  invalid({ pass: true });
  invalid({});
  invalid(fixture(p1), { ...p1, seconds: 1 });
  invalid(fixture(p1), { ...p1, face: "W" });
  for (const change of [
    (r) => r.samples.pop(),
    (r) => (r.cellId = "other"),
    (r) => (r.profile = "P4"),
    (r) => (r.mode = "offline"),
    (r) => r.endMonotonicNs--,
    (r) => r.samples[1].monotonicNs++,
    (r) => (r.initialProcesses = []),
    (r) => (r.enginePid = 999),
    (r) => r.samples[2].processes.pop(),
    (r) => (r.samples[2].processes[0].pid = 9),
    (r) => (r.samples[2].processes[0].cpuTimeNs = 0),
    (r) => (r.samples[2].processes[1].threads = 0.2),
    (r) => r.samples[2].processes.push({ ...r.samples[2].processes[0], handles: 1 }),
    (r) => (r.samples[0].processes[0].p95 = 0),
    (r) => (r.samples[0].status = "PASS"),
    (r) => (r.pass = true),
    (r) => (r.samples[0].gpuPercent = 101),
    (r) => (r.samples[0].gcMs = NaN),
    (r) => (r.samples[0].wasmPages = "1"),
    (r) => delete r.samples[0].queueBytes,
    (r) => delete r.samples[0].jsHeapBytes,
    (r) => delete r.samples[0].processes[0].workingSetBytes,
    (r) => (r.samples[0].processes[0].privateCommitBytes = -1),
  ]) {
    const raw = fixture(p1);
    change(raw);
    invalid(raw);
  }
});

test("采集入口按实际墙钟复算逐秒 CPU，拒绝跨秒、错轮、丢失采样和错误的终点", () => {
  const identity = {
    runId: "run",
    candidateId: "candidate",
    matrixHash: "matrix",
    specHash: "spec",
    budgetHash: "budget",
  };
  const manifest = { ...identity, machine: { fingerprint: "machine" } };
  const raw = { ...fixture(p1), ...identity, client: p1.client, round: p1.round, fingerprint: "machine" };
  for (const row of raw.samples) row.scheduledNs = row.monotonicNs;
  raw.samples[60].monotonicNs += 2e8;
  raw.samples.at(-1).monotonicNs += 100;
  raw.endMonotonicNs += 100;
  const run = () => recomputeCapture(raw, p1, "T11", manifest);
  const result = run();
  assert.equal(result.tree.cpuCores.max, 1.5 / 0.8);
  assert.equal(result.worstCpuWindows[0].second, 62);
  assert.equal(result.engine.cpuCores.max, 0.5 / 0.8);
  assert.equal(result.elapsedSeconds, p1.seconds + 1e-7);
  for (const bad of [
    { round: 0 },
    { test: "T01" },
    { source: "simulation" },
    { endMonotonicNs: raw.endMonotonicNs + 1 },
  ])
    assert.throws(() => recomputeCapture({ ...raw, ...bad }, p1, "T11", manifest), { code: "INVALID_EVIDENCE" });
  raw.samples[60].monotonicNs += 8e8;
  assert.throws(run, /monotonicNs/);
  raw.samples[60].monotonicNs -= 1e9;
  delete raw.samples[60].scheduledNs;
  assert.throws(run, /scheduledNs/);
});

test("P1 去重，排除预热，最近秩正好允许 30 个高值", () => {
  const run = (count) =>
    recomputeResources(
      fixture(p1, (sample, s) => {
        const proc = sample.processes[0];
        proc.cpuTimeNs += Math.min(s, 60 + count) * 1e9;
        sample.processes.push({ ...proc });
      }),
      p1,
    );
  const result = run(30);
  assert.equal(result.pass, true);
  assert.deepEqual(result.tree.cpuCores, { sampleCount: 600, p50: 1.5, p95: 1.5, p99: 2.5, p99_9: 2.5, max: 2.5 });
  assert.equal(result.engine.cpuCores.p95, 0.5);
  assert.equal(result.tree.privateMiB.max, 200);
  assert.equal(result.tree.workingSetMiB.max, 160);
  assert.equal(result.tree.rssMiB.max, 140);
  assert.equal(result.telemetry.jsHeapMiB.max, 1);
  assert.equal(result.worstCpuWindows[0].second, 61);
  assert.equal(run(31).pass, false);
});

test("D 的 N 引擎与整树独立判定，P4 只用私有提交相对空宿主计算增量", () => {
  const cell = find("D", "P4");
  const raw = fixture(cell, ({ processes: [a, b] }, s) => {
    a.cpuTimeNs = b.cpuTimeNs = 9e9 + s * 1.5e9;
    a.privateCommitBytes = (s <= 60 ? 900 : 512) * mib;
    b.privateCommitBytes = 1088 * mib;
    b.workingSetBytes = 4000 * mib;
  });
  raw.emptyHostProcesses.push({ ...raw.emptyHostProcesses[0] });
  const result = recomputeResources(raw, cell);
  assert.equal(result.pass, true);
  assert.equal(result.tree.privateDeltaMiB.max, 1536);
  assert.equal(result.tree.cpuCores.p95, 3);
  const [engine, host] = raw.samples[60].processes;
  engine.privateCommitBytes++;
  host.privateCommitBytes--;
  assert.equal(recomputeResources(raw, cell).pass, false);
  engine.privateCommitBytes--;
  host.privateCommitBytes += 2;
  assert.equal(recomputeResources(raw, cell).pass, false);
  delete raw.emptyHostProcesses;
  invalid(raw, cell);
});

test("整树 CPU 合格时仍独立执行 P1 和 P4 引擎上限", () => {
  for (const cell of [p1, find("N", "P4")]) {
    const raw = fixture(cell, ({ processes: [a, b] }, s) => {
      a.cpuTimeNs = 9e9 + s * (cell.graph === "P1" ? 500000001 : 1500000001);
      b.cpuTimeNs = 9e9 + s * 5e8;
    });
    const result = recomputeResources(raw, cell);
    assert.equal(result.pass, false);
    assert.deepEqual(
      result.checks.filter((c) => !c.pass).map((c) => c.metric),
      ["engine.cpuCores.p95"],
    );
  }
});

test("压力格无 S 预热，W 无引擎，P4 整树超限", () => {
  const cell = find("W", "P4", "cpu50");
  const result = recomputeResources(
    fixture(cell, (sample, s) => (sample.processes[0].cpuTimeNs = s * 3.1e9 + 9e9)),
    cell,
  );
  assert.equal(result.pass, false);
  assert.equal(result.engine, null);
  assert.equal(result.measuredSeconds, 1800);
});

test("长稳同状态比较，保留状态间隔，剔除首次 15 分钟及桶内孤立尖峰", () => {
  const cell = find("W", "P4", "loop");
  const raw = fixture(cell, (sample, s) => {
    const hidden = s > 9000 && s <= 16200;
    sample.windowState = hidden ? "hidden" : "open";
    sample.processes[0].privateCommitBytes = (s <= 900 || s % 300 === 0 ? 1400 : hidden ? 900 : 100) * mib;
  });
  const result = recomputeResources(raw, cell);
  assert.equal(result.pass, true);
  assert.equal(result.tree.privateMiB.max, 1400);
  const { open, hidden } = result.stability.byState;
  assert.equal(open.tree.points.length, 69);
  assert.equal(hidden.tree.points.length, 24);
  assert.equal(open.tree.points[27].second, 16350);
  assert.equal(open.tree.slopeMiBPerHour, 0);
  assert.equal(hidden.tree.deltaMiB, 0);
  raw.samples[9000].windowState = "open";
  assert.equal(recomputeResources(raw, cell).pass, false);
  delete raw.samples[0].windowState;
  invalid(raw, cell);
});

test("引擎斜率单独超限，句柄和线程刚好达上限", () => {
  const cell = find("N", "P1", "loop");
  const raw = fixture(cell, ({ processes: [engine] }, s) => {
    engine.privateCommitBytes += Math.floor((s - 1) / 300) * (mib / 8);
    if (s === cell.seconds) {
      engine.handles += 10;
      engine.threads += 2;
    }
  });
  const result = recomputeResources(raw, cell);
  assert.equal(result.pass, false);
  assert.equal(result.stability.byState.open.engine.slopeMiBPerHour, 1.5);
  assert.deepEqual(
    result.checks.filter((c) => !c.pass).map((c) => c.metric),
    ["open.engine.slopeMiBPerHour"],
  );
});

test("长稳线性回归按小时，分别查出整树和引擎增长、首尾中位数差、句柄与线程增长", () => {
  const cell = find("N", "P1", "loop");
  const raw = fixture(cell, ({ processes: [a, b] }, s) => {
    const step = Math.floor((s - 1) / 300);
    a.privateCommitBytes += step * mib;
    b.privateCommitBytes += step * mib;
    if (s === cell.seconds) {
      a.handles += 11;
      a.threads += 3;
    }
  });
  const result = recomputeResources(raw, cell);
  const { tree, engine } = result.stability.byState.open;
  assert.equal(engine.slopeMiBPerHour, 12);
  assert.equal(tree.slopeMiBPerHour, 24);
  assert.equal(engine.deltaMiB, 90);
  assert.equal(tree.deltaMiB, 180);
  assert.equal(result.pass, false);
  assert.equal(result.checks.filter((c) => !c.pass).length, 6);
});
