import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import test from "node:test";
import matrix from "./matrix.v1.json" with { type: "json" };
import { expand } from "../../scripts/live/matrix.mjs";
import { recomputeResources } from "../../scripts/live/judges/resources.mjs";
import {
  collectResources,
  readTelemetry,
  scheduledTime,
  validateSnapshot,
} from "../../scripts/live/resource-sampler.mjs";

const root = {
  pid: 42,
  parentPid: 1,
  startUtcTicks: "639000000000000001",
  cpuTimeNs: 100,
  privateCommitBytes: 123,
  workingSetBytes: 234,
  threads: 4,
  handles: 10,
};
const child = { ...root, pid: 43, parentPid: 42, startUtcTicks: "639000000000000002" };
const snapshot = (rows, previous) => validateSnapshot(rows, [42], [99], previous);

test("按启动时间和 PID 去重，拒绝越界、采集器以及不完整的 CPU 区间", () => {
  const prior = snapshot([child, root, root]);
  assert.equal(prior.length, 2);
  assert.equal(prior[0].rssBytes, child.workingSetBytes);
  assert.throws(() => snapshot([root, { ...root, handles: 11 }]), /conflicting/);
  assert.throws(() => snapshot([root, { ...child, pid: 99 }]), /unexpected/);
  assert.throws(() => snapshot([root, { ...child, parentPid: 8 }]), /unrelated/);
  assert.throws(() => snapshot([root, { ...child, startUtcTicks: "1" }]), /unrelated/);
  assert.throws(() => snapshot([{ ...root, threads: null }]), /threads/);
  assert.throws(() => snapshot([root], prior), /coverage/);
  assert.throws(() => snapshot([root, child], snapshot([root])), /coverage/);
  assert.throws(() => snapshot([root, { ...child, startUtcTicks: "639000000000000003" }], prior), /reused/);
  assert.throws(() => snapshot([root, { ...child, cpuTimeNs: 99 }], prior), /decreasing/);
});

test("调度锚定起点，拒绝提前和跨秒补采", () => {
  const frame = { index: 2, queryStartNs: 2e9 + 21, monotonicNs: 2e9 + 1000 };
  assert.equal(scheduledTime(20, 2, frame), 2e9 + 20);
  assert.throws(() => scheduledTime(22, 2, frame), /early/);
  assert.throws(() => scheduledTime(20, 2, { ...frame, monotonicNs: 3e9 + 20 }), /missed/);
});

test("独立遥测保留实测零值，缺项无数值，拒绝非法读数", async () => {
  const data = await readTelemetry({ gcMs: () => 0, queueBytes: () => null }, {});
  assert.equal(data.gcMs, 0);
  assert.equal(Object.hasOwn(data, "queueBytes"), false);
  assert.ok(data.unmeasured.includes("queueBytes"));
  await assert.rejects(readTelemetry({ gpuPercent: () => 101 }, {}), /gpuPercent/);
  await assert.rejects(readTelemetry({ jsHeapBytes: () => NaN }, {}), /jsHeapBytes/);
  await assert.rejects(collectResources({ rootPids: [process.pid], seconds: 1 }), /collector/);
  await assert.rejects(collectResources({ rootPids: ["1"], seconds: 1 }), /rootPids/);
});

test("外部遥测超时和主动取消均终止等待", async () => {
  const sources = { gcMs: () => new Promise(() => {}) };
  const controller = new AbortController();
  const pending = readTelemetry(sources, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(readTelemetry(sources, {}), /telemetry timeout/);
});

test("内存契约夹具由现有判定器独立复算，缺一项即拒绝", async () => {
  const cell = expand({ matrix, requirements: { features: [], outputs: [] } }).find(
    (c) => c.group === "S" && c.face === "N" && c.graph === "P4",
  );
  const raw = {
    mode: "physical",
    cellId: cell.cellId,
    profile: cell.graph,
    sampleRateHz: cell.rate,
    enginePid: root.pid,
    emptyHostProcesses: [root],
    initialProcesses: snapshot([root]),
    startMonotonicNs: 50,
    endMonotonicNs: 50 + cell.seconds * 1e9,
    samples: [],
  };
  const sources = { gpuPercent: () => 1, gcMs: () => 2, jsHeapBytes: () => 3, wasmPages: () => 4, queueBytes: () => 5 };
  for (let index = 1; index <= cell.seconds; index++) {
    const monotonicNs = 50 + index * 1e9;
    raw.samples.push({
      monotonicNs,
      scheduledNs: monotonicNs,
      processes: snapshot([{ ...root, cpuTimeNs: root.cpuTimeNs + index * 5e8 }]),
      ...(await readTelemetry(sources, { index })),
    });
  }
  assert.equal(recomputeResources(raw, cell).tree.cpuCores.p95, 0.5);
  delete raw.samples[0].wasmPages;
  assert.throws(() => recomputeResources(raw, cell), /wasmPages/);
});

test("Windows 本地无网络 Node 父子实采三秒，仅统计目标树", { timeout: 25000 }, async (t) => {
  const worker = `
    const end = Date.now() + 18000;
    setInterval(() => {
      if (Date.now() >= end) process.exit();
      const until = performance.now() + 35;
      while (performance.now() < until) {}
    }, 100);
  `;
  const target = spawn(
    process.execPath,
    [
      "-e",
      `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], {stdio:'ignore'});
    process.on('disconnect', () => child.kill());
    child.on('exit', () => process.exit());
    child.on('spawn', () => process.send(child.pid));
  `,
    ],
    { cwd: tmpdir(), windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  const exited = once(target, "exit");
  try {
    const [childPid] = await once(target, "message", { signal: AbortSignal.timeout(5000) });
    const raw = await collectResources({ rootPids: [target.pid, target.pid], seconds: 3, enginePid: childPid });
    assert.equal(raw.mode, "fixture");
    assert.equal(raw.samples.length, 3);
    assert.deepEqual(raw.unmeasured, ["gcMs", "gpuPercent", "jsHeapBytes", "queueBytes", "wasmPages", "windowState"]);
    assert.equal(Object.hasOwn(raw, "pass"), false);
    const findChild = (rows) => rows.find((row) => row.pid === childPid);
    let last = findChild(raw.initialProcesses);
    for (const [i, sample] of raw.samples.entries()) {
      assert.equal(sample.scheduledNs, raw.startMonotonicNs + (i + 1) * 1e9);
      assert.ok(sample.monotonicNs >= sample.scheduledNs && sample.monotonicNs < sample.scheduledNs + 1e9);
      const ids = new Set(sample.processes.map((p) => p.pid));
      assert.equal(ids.size, sample.processes.length);
      assert.ok(ids.has(target.pid) && !ids.has(process.pid));
      const current = findChild(sample.processes);
      assert.equal(current.parentPid, target.pid);
      assert.ok(current.cpuTimeNs >= last.cpuTimeNs);
      for (const p of sample.processes) {
        assert.ok(p.pid === target.pid || ids.has(p.parentPid));
        assert.ok(p.privateCommitBytes > 0 && p.workingSetBytes > 0 && p.threads > 0 && p.handles > 0);
        assert.equal(p.rssBytes, p.workingSetBytes);
      }
      last = current;
    }
    assert.ok(last.cpuTimeNs > findChild(raw.initialProcesses).cpuTimeNs);
    t.diagnostic(
      JSON.stringify({
        elapsedNs: raw.endMonotonicNs - raw.startMonotonicNs,
        childCpuDeltaNs: last.cpuTimeNs - findChild(raw.initialProcesses).cpuTimeNs,
        privateCommitBytes: last.privateCommitBytes,
        workingSetBytes: last.workingSetBytes,
        threads: last.threads,
        handles: last.handles,
      }),
    );
  } finally {
    if (target.connected) target.disconnect();
    await exited;
  }
});
