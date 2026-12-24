import matrix from "../../../tests/live/matrix.v1.json" with { type: "json" };
import { expand } from "../matrix.mjs";
import {
  EvidenceError,
  rejectDerivedFields,
  requireFiniteNumber,
  requireNonNegativeInteger as uint,
  requireObject,
} from "./errors.mjs";
import { nearestRankPercentile, summarize } from "./statistics.mjs";

const MIB = 1024 ** 2;
const SECOND = 1e9;
const cells = new Map(
  expand({ matrix, requirements: { features: [], outputs: [] } })
    .filter((c) => c.group === "S" || c.group === "X" || c.group === "OUT08")
    .map((c) => [c.cellId, c]),
);

function check(condition, path, message = "missing or inconsistent resource evidence") {
  if (!condition) throw new EvidenceError("INVALID_EVIDENCE", message, path);
}

function record(value, path) {
  requireObject(value, path);
  rejectDerivedFields(value, path);
  return value;
}

function unique(rows, fields, path) {
  check(Array.isArray(rows) && rows.length > 0, path);
  const result = new Map();
  for (const [i, row] of rows.entries()) {
    const key = `${path}[${i}]`;
    record(row, key);
    check(uint(row.pid, `${key}.pid`) > 0, `${key}.pid`);
    const prior = result.get(row.pid);
    for (const field of fields) {
      uint(row[field], `${key}.${field}`);
      check(!prior || prior[field] === row[field], `${key}.${field}`, "conflicting duplicate PID");
    }
    result.set(row.pid, row);
  }
  return result;
}

const counters = ["privateCommitBytes", "workingSetBytes", "rssBytes", "threads", "handles"];
const processFields = ["cpuTimeNs", ...counters];

// 每秒末读内存和计数器。缺少进出树边界的 CPU 读数时无法重建该秒，拒绝猜测。
function interval(current, previous, enginePid, elapsed, path) {
  check(current.size === previous.size, path, "incomplete PID coverage");
  const tree = { cpuTimeNs: 0, privateCommitBytes: 0, workingSetBytes: 0, rssBytes: 0, threads: 0, handles: 0 };
  let engine;
  for (const [pid, row] of current) {
    const before = previous.get(pid);
    check(before && row.cpuTimeNs >= before.cpuTimeNs, path, "missing PID or decreasing CPU counter");
    const delta = row.cpuTimeNs - before.cpuTimeNs;
    tree.cpuTimeNs = uint(tree.cpuTimeNs + delta, path);
    for (const name of counters) tree[name] = uint(tree[name] + row[name], path);
    if (pid === enginePid) engine = metrics(row, delta / elapsed);
  }
  return { tree: metrics(tree, tree.cpuTimeNs / elapsed), engine };
}

function metrics(row, cpuCores) {
  return {
    cpuCores,
    privateMiB: row.privateCommitBytes / MIB,
    workingSetMiB: row.workingSetBytes / MIB,
    rssMiB: row.rssBytes / MIB,
    threads: row.threads,
    handles: row.handles,
  };
}

function telemetry(row, path) {
  const gpuPercent = requireFiniteNumber(row.gpuPercent, `${path}.gpuPercent`);
  check(gpuPercent >= 0 && gpuPercent <= 100, `${path}.gpuPercent`);
  const gcMs = requireFiniteNumber(row.gcMs, `${path}.gcMs`);
  check(gcMs >= 0, `${path}.gcMs`);
  return {
    gpuPercent,
    gcMs,
    jsHeapMiB: uint(row.jsHeapBytes, `${path}.jsHeapBytes`) / MIB,
    wasmPages: uint(row.wasmPages, `${path}.wasmPages`),
    queueBytes: uint(row.queueBytes, `${path}.queueBytes`),
  };
}

function summaries(rows, scope) {
  return Object.fromEntries(
    Object.keys(rows[0][scope]).map((key) => [key, summarize(rows.map((row) => row[scope][key]))]),
  );
}

const median = (values) => nearestRankPercentile(values, 0.5);

// 回归自变量保留真实经过时间。同一五分钟墙钟桶内不同窗口状态各自取中位数。
function growth(rows, scope) {
  const first = rows.slice(0, 900),
    last = rows.slice(-900);
  function difference(key) {
    const middle = (part) => median(part.map((row) => row[scope][key]));
    return middle(last) - middle(first);
  }
  const buckets = new Map();
  for (const row of rows) {
    const index = Math.floor((row.second - 901) / 300);
    if (!buckets.has(index)) buckets.set(index, []);
    buckets.get(index).push(row);
  }
  const points = Array.from(buckets.values(), (part) => ({
    second: median(part.map((row) => row.measuredAt)),
    privateMiB: median(part.map((row) => row[scope].privateMiB)),
    count: part.length,
  }));
  const n = points.length;
  const sumX = points.reduce((sum, p) => sum + p.second, 0);
  let xy = 0,
    xx = 0;
  for (const p of points) {
    const dx = n * p.second - sumX;
    xy += dx * (p.privateMiB - points[0].privateMiB);
    xx += dx * dx;
  }
  return {
    points,
    slopeMiBPerHour: (3600 * n * xy) / xx,
    deltaMiB: difference("privateMiB"),
    ...(scope === "engine"
      ? {
          handlesDelta: last.at(-1).engine.handles - first[0].engine.handles,
          threadsDelta: last.at(-1).engine.threads - first[0].engine.threads,
        }
      : {}),
  };
}

function soak(rows, cell, limit) {
  const states = new Map();
  const durations = {};
  for (const row of rows) {
    const state = row.windowState;
    durations[state] = (durations[state] ?? 0) + row.elapsed;
    if (row.second <= 900) continue;
    if (!states.has(state)) states.set(state, []);
    states.get(state).push(row);
  }
  for (const state of Object.keys(durations)) durations[state] /= SECOND;
  if (cell.machine === "H2" && cell.face === "N") limit("closedSeconds", durations.closed ?? 0, 28800, ">=");
  if (cell.machine === "H2" && cell.face === "W") limit("hiddenSeconds", durations.hidden ?? 0, 7200, ">=");
  const byState = {};
  for (const [state, part] of states) {
    check(part.length >= 1800, `windowState.${state}`, "need two disjoint 15-minute samples per state");
    const tree = growth(part, "tree");
    limit(`${state}.tree.slopeMiBPerHour`, tree.slopeMiBPerHour, 8);
    limit(`${state}.tree.deltaMiB`, tree.deltaMiB, 128);
    byState[state] = { seconds: part.length, tree };
    if (part[0].engine) {
      const engine = growth(part, "engine");
      byState[state].engine = engine;
      limit(`${state}.engine.slopeMiBPerHour`, engine.slopeMiBPerHour, 1);
      limit(`${state}.engine.deltaMiB`, engine.deltaMiB, 32);
      limit(`${state}.engine.handlesDelta`, engine.handlesDelta, 10);
      limit(`${state}.engine.threadsDelta`, engine.threadsDelta, 2);
    }
  }
  return { durations, byState };
}

/** 单格资源子判据。initialProcesses 是起点快照，samples 是每秒末快照，CPU 时间为累计纳秒。 */
export function recomputeResources(raw, cell) {
  record(raw, "raw");
  requireObject(cell, "cell");
  const frozen = cells.get(cell.cellId);
  check(
    frozen &&
      Object.keys(frozen).every((key) =>
        Array.isArray(frozen[key])
          ? Array.isArray(cell[key]) &&
            cell[key].length === frozen[key].length &&
            frozen[key].every((v, i) => cell[key][i] === v)
          : cell[key] === frozen[key],
      ),
    "cell",
  );
  check(
    raw.mode === "physical" &&
      raw.cellId === cell.cellId &&
      raw.profile === cell.graph &&
      raw.sampleRateHz === cell.rate,
    "raw.cell",
  );
  const start = uint(raw.startMonotonicNs, "startMonotonicNs");
  const end = uint(raw.endMonotonicNs, "endMonotonicNs");
  check(end - start >= cell.seconds * SECOND, "duration");
  check(Array.isArray(raw.samples) && raw.samples.length === cell.seconds, "samples");
  const warmupSeconds = cell.group === "S" ? 60 : 0;
  const long = cell.group === "X" && cell.input === "loop";
  const native = cell.face === "N" || cell.face === "D";
  let previous = unique(raw.initialProcesses, processFields, "initialProcesses");
  check(native ? previous.has(raw.enginePid) : raw.enginePid === undefined, "enginePid");
  let baseline = 0;
  if (cell.graph === "P4") {
    const idle = unique(raw.emptyHostProcesses, ["privateCommitBytes"], "emptyHostProcesses");
    for (const row of idle.values()) baseline = uint(baseline + row.privateCommitBytes, "emptyHostProcesses");
    check(baseline > 0, "emptyHostProcesses");
  }
  const rows = [];
  let time = start;
  const scheduled = Object.hasOwn(raw.samples[0] ?? {}, "scheduledNs");
  for (const [i, sample] of raw.samples.entries()) {
    const path = `samples[${i}]`;
    record(sample, path);
    const elapsed = uint(sample.monotonicNs, `${path}.monotonicNs`) - time;
    // 真实计时器每秒按起点调度，允许在对应的秒内晚到。无调度时间的旧数据只能自证精确采样。
    const due = start + (i + 1) * SECOND;
    check(scheduled === Object.hasOwn(sample, "scheduledNs"), `${path}.scheduledNs`);
    if (scheduled) {
      check(sample.scheduledNs === due, `${path}.scheduledNs`);
      check(sample.monotonicNs >= due && sample.monotonicNs < due + SECOND, `${path}.monotonicNs`);
    } else check(elapsed === SECOND, `${path}.monotonicNs`);
    time = sample.monotonicNs;
    const current = unique(sample.processes, processFields, `${path}.processes`);
    const { tree, engine } = interval(current, previous, raw.enginePid, elapsed, `${path}.processes`);
    previous = current;
    const extra = telemetry(sample, path);
    if (long)
      check((native ? ["open", "closed"] : ["open", "hidden"]).includes(sample.windowState), `${path}.windowState`);
    if (i < warmupSeconds) continue;
    if (cell.graph === "P4") tree.privateDeltaMiB = tree.privateMiB - baseline / MIB;
    rows.push({
      second: i + 1,
      measuredAt: (time - start) / SECOND,
      elapsed,
      windowState: sample.windowState,
      tree,
      engine,
      extra,
    });
  }
  check(time === end, "endMonotonicNs");
  const checks = [];
  function limit(metric, actual, threshold, operator = "<=") {
    checks.push({
      metric,
      actual,
      threshold,
      operator,
      pass: operator === ">=" ? actual >= threshold : actual <= threshold,
    });
  }
  const tree = summaries(rows, "tree");
  const engine = native ? summaries(rows, "engine") : null;
  const p4 = cell.graph === "P4";
  if (p4 || cell.graph === "P1") {
    limit("tree.cpuCores.p95", tree.cpuCores.p95, p4 ? 3 : 1.5);
    if (native) limit("engine.cpuCores.p95", engine.cpuCores.p95, p4 ? 1.5 : 0.5);
  }
  if (p4) {
    limit("tree.privateDeltaMiB.max", tree.privateDeltaMiB.max, 1536);
    if (native) limit("engine.privateMiB.max", engine.privateMiB.max, 512);
  }
  const stability = long ? soak(rows, cell, limit) : null;
  return {
    test: long ? "T12" : "T11",
    scope: "resources",
    cellId: cell.cellId,
    warmupSeconds,
    durationSeconds: cell.seconds,
    elapsedSeconds: (end - start) / SECOND,
    measuredSeconds: rows.length,
    tree,
    engine,
    telemetry: summaries(rows, "extra"),
    stability,
    checks,
    worstCpuWindows: rows
      .sort((a, b) => b.tree.cpuCores - a.tree.cpuCores)
      .slice(0, 10)
      .map(({ second, tree }) => ({ second, cpuCores: tree.cpuCores })),
    pass: checks.every((item) => item.pass),
  };
}
