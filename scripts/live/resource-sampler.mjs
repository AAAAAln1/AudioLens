import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// PowerShell 5 脚本保持 ASCII。每秒单次读取父子关系快照，避免挤占采样窗口，仍校验创建时间和计数器。
const script = fileURLToPath(new URL("./resource-sampler.ps1", import.meta.url));
const secondNs = 1e9;
const fields = ["cpuTimeNs", "privateCommitBytes", "workingSetBytes", "threads", "handles"];
const providers = {
  gpuPercent: (value) => Number.isFinite(value) && value >= 0 && value <= 100,
  jsHeapBytes: isCount,
  wasmPages: isCount,
  queueBytes: isCount,
  gcMs: (value) => Number.isFinite(value) && value >= 0,
  windowState: (value) => ["open", "hidden", "closed"].includes(value),
};

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function check(condition, message) {
  if (!condition) throw new Error(`resource-sampler: ${message}`);
}

function validPid(pid) {
  return isCount(pid) && pid > 0 && pid <= 0x7fffffff;
}

// 判定器只按 PID 差分。启动标识保留为字符串，避免 UTC ticks 转 Number 丢失精度。
export function validateSnapshot(rows, roots, excluded, previous) {
  check(Array.isArray(rows) && rows.length, "empty snapshot");
  const byPid = new Map();
  for (const row of rows) {
    const { pid, parentPid, startUtcTicks } = row;
    check(validPid(pid) && isCount(parentPid) && !excluded.includes(pid), "unexpected PID");
    check(typeof startUtcTicks === "string" && /^[1-9]\d{0,18}$/.test(startUtcTicks), "startUtcTicks");
    for (const key of fields) check(isCount(row[key]), `unavailable ${key}`);
    const prior = byPid.get(pid);
    if (prior) {
      check(
        ["parentPid", "startUtcTicks", ...fields].every((k) => row[k] === prior[k]),
        "conflicting PID",
      );
      continue;
    }
    // Windows 上 RSS 和工作集同源，不能将它们相加或视作两次独立测量。
    byPid.set(pid, Object.freeze({ ...row, rssBytes: row.workingSetBytes }));
  }
  const connected = new Set(roots);
  for (const root of roots) check(byPid.has(root), "missing root");
  for (const row of byPid.values()) {
    const path = new Set();
    let current = row;
    while (!connected.has(current.pid)) {
      check(!path.has(current.pid), "parent cycle");
      path.add(current.pid);
      const parent = byPid.get(current.parentPid);
      check(parent && BigInt(parent.startUtcTicks) <= BigInt(current.startUtcTicks), "unrelated process");
      current = parent;
    }
    for (const id of path) connected.add(id);
  }
  if (previous) {
    check(previous.length === byPid.size, "incomplete PID coverage");
    for (const before of previous) {
      const now = byPid.get(before.pid);
      check(now && now.startUtcTicks === before.startUtcTicks, "PID changed or reused");
      check(now.cpuTimeNs >= before.cpuTimeNs, "decreasing CPU counter");
    }
  }
  return Object.freeze([...byPid.values()]);
}

// 每个回调独立读取已按采样区间对齐的外部数据。缺失值不参与数值计算。
export async function readTelemetry(sources, interval) {
  const unmeasured = [];
  const values = {};
  const controller = new AbortController();
  const signal = interval.signal ? AbortSignal.any([interval.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const context = Object.freeze({ ...interval, signal });
  const timer = setTimeout(() => controller.abort(new Error("telemetry timeout")), 1000);
  const aborted = new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  try {
    await Promise.race([
      aborted,
      Promise.all(
        Object.entries(providers).map(async ([key, accepts]) => {
          const value = await sources[key]?.(context);
          if (value === null || value === undefined) unmeasured.push(key);
          else {
            check(accepts(value), `invalid ${key}`);
            values[key] = value;
          }
        }),
      ),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return { ...values, unmeasured: unmeasured.sort() };
}

export function scheduledTime(start, index, frame) {
  const due = start + index * secondNs;
  check(frame.index === index && isCount(frame.queryStartNs) && isCount(frame.monotonicNs), "invalid frame");
  check(frame.queryStartNs <= frame.monotonicNs && (index === 0 || frame.queryStartNs >= due), "early sample");
  check(
    frame.monotonicNs >= due && frame.monotonicNs < due + secondNs,
    `missed sample ${index}, latenessNs=${frame.monotonicNs - due}, queryNs=${frame.monotonicNs - frame.queryStartNs}`,
  );
  return due;
}

/**
 * 独立 Node 进程调用 collectResources({ rootPids: [child.pid], seconds: 3 })。
 * 正式采集由调用方提供 mode、冻结 cell、引擎 PID 和实测空宿主快照。
 * sources 的键与判定器同名，回调接收相对 Stopwatch 时钟的前后边界及本秒进程。
 * 返回内存原始记录，不写证据、不判定。失败时仅清理本次启动的 PowerShell。
 */
export async function collectResources({
  rootPids,
  cell,
  seconds = cell?.seconds,
  enginePid,
  emptyHostProcesses,
  mode = "fixture",
  sources = {},
  signal,
}) {
  check(Array.isArray(rootPids) && rootPids.length && rootPids.every(validPid), "invalid rootPids");
  const roots = [...new Set(rootPids)];
  check(!roots.includes(process.pid), "collector cannot be a root");
  check(isCount(seconds) && seconds > 0 && seconds <= 0x7fffffff, "invalid seconds");
  check(
    mode === "fixture" || (mode === "diagnostic" && !cell) || (mode === "physical" && cell?.cellId),
    "invalid mode or missing cell",
  );
  if (cell) check(cell.seconds === seconds, "cell duration mismatch");
  if (enginePid !== undefined) check(validPid(enginePid), "invalid enginePid");
  for (const [key, source] of Object.entries(sources)) {
    check(Object.hasOwn(providers, key) && typeof source === "function", `invalid source ${key}`);
  }
  signal?.throwIfAborted();
  check(process.platform === "win32", "Windows required");
  const executable = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const child = spawn(
    executable,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      script,
      "-Roots",
      roots.join(","),
      "-Collector",
      String(process.pid),
      "-Seconds",
      String(seconds),
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const done = once(child, "close").catch((error) => [null, error.code]);
  let diagnostic = "";
  child.stderr.on("data", (chunk) => {
    diagnostic = (diagnostic + chunk).slice(-1024);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const raw = {
    mode,
    clock: "Stopwatch.Elapsed.Ticks * 100 ns",
    rssSource: "Process.WorkingSet64",
    ...(cell && { cellId: cell.cellId, profile: cell.graph, sampleRateHz: cell.rate }),
    ...(enginePid !== undefined && { enginePid }),
    ...(emptyHostProcesses && { emptyHostProcesses }),
    samples: [],
  };
  let previous;
  let index = 0;
  let timer;
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    timer = setTimeout(stop, 15000);
    for await (const line of lines) {
      timer.refresh();
      signal?.throwIfAborted();
      const frame = JSON.parse(line);
      const { monotonicNs, queryStartNs } = frame;
      const scheduledNs = scheduledTime(raw.startMonotonicNs ?? monotonicNs, index, frame);
      const processes = validateSnapshot(frame.processes, roots, [process.pid, child.pid], previous);
      if (!index) {
        if (enginePid !== undefined)
          check(
            processes.some((p) => p.pid === enginePid),
            "missing engine",
          );
        raw.startMonotonicNs = monotonicNs;
        raw.initialQueryStartNs = queryStartNs;
        raw.initialProcesses = processes;
      } else {
        const interval = Object.freeze({
          index,
          previousNs: raw.endMonotonicNs,
          scheduledNs,
          monotonicNs,
          processes,
          signal,
        });
        const extra = await readTelemetry(sources, interval);
        raw.samples.push({ scheduledNs, monotonicNs, queryStartNs, processes, ...extra });
      }
      raw.endMonotonicNs = monotonicNs;
      previous = processes;
      index++;
    }
    const [code, reason] = await done;
    signal?.throwIfAborted();
    check(code === 0, `PowerShell ${reason ?? code}: ${diagnostic.trim()}`);
    check(index === seconds + 1, "incomplete capture");
    raw.unmeasured = [...new Set(raw.samples.flatMap((sample) => sample.unmeasured))];
    if (cell?.graph === "P4" && !emptyHostProcesses?.length) raw.unmeasured.push("emptyHostProcesses");
    if (["N", "D"].includes(cell?.face) && !enginePid) raw.unmeasured.push("enginePid");
    return raw;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) stop();
    await done;
  }
}
