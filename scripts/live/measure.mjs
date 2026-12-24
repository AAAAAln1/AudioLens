import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { findLatestRun } from "./candidate.mjs";
import { machineBlock, plan, verifyCandidate } from "./dispatch.mjs";
import { doctor, hash, now, print, read, root, safe, write } from "./io.mjs";
import { specHash } from "./matrix.mjs";
import { controlDiagnostic } from "./wasapi.mjs";
import { recomputeCapture, requiredSpace, selectCells, setupGaps } from "./measurement.mjs";

const command = ["node", "scripts/live/measure.mjs", ...process.argv.slice(2)];
const startedUtc = now(),
  start = performance.now();
let attempt;
function report(status, details) {
  const exitCode = { DIAGNOSTIC: 0, FAIL: 1, BLOCKED: 2, INVALID_EVIDENCE: 3 }[status];
  const result = {
    status,
    exitCode,
    startedUtc,
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - start,
    command,
    official: false,
    ...details,
  };
  if (attempt) write(path.join(attempt, "result.json"), result);
  print({ ...result, cells: result.cells?.length, attempt });
  process.exitCode = exitCode;
}

function probe(exe) {
  if (!fs.existsSync(exe)) return { missing: ["原生引擎未构建，请先运行 live:build -- --release"], devices: [] };
  const result = spawnSync(exe, ["devices"], { encoding: "utf8", timeout: 30000, windowsHide: true });
  write(path.join(attempt, "devices.json"), {
    engineHash: hash(exe),
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error?.message,
  });
  if (result.status !== 0) return { missing: ["实际 WASAPI 端点枚举失败，检查 devices.json"], devices: [] };
  const devices = JSON.parse(result.stdout);
  if (!Array.isArray(devices) || devices.some((d) => !/^[a-f0-9]{64}$/.test(d.id))) throw Error("设备探测结果无效");
  return { devices, missing: [] };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      machine: { type: "string" },
      matrix: { type: "string" },
      test: { type: "string" },
      surface: { type: "string" },
      hours: { type: "string" },
      cell: { type: "string" },
      diagnostic: { type: "boolean" },
      count: { type: "string" },
    },
  });
  const [mode] = positionals;
  if (positionals.length !== 1 || !["hardware", "bench", "soak"].includes(mode)) throw Error("测量类型无效");
  if (process.version !== "v22.19.0") return report("BLOCKED", { reason: "需 Node 22.19.0" });
  if (hash(path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md")) !== specHash) throw Error("当前规范已变化");
  const run = findLatestRun();
  const { manifest, directory } = run;
  attempt = fs.mkdtempSync(safe(directory, `review/${mode}-`));
  const identity = { runId: manifest.runId, candidateId: manifest.candidateId, specHash };
  write(path.join(attempt, "START.json"), { ...identity, command, startedUtc });
  if (manifest.candidateId) verifyCandidate(run);
  const exe = safe(
    root,
    manifest.candidateId
      ? `release/live/${manifest.candidateId}/windows-local/audiolens-engine.exe`
      : "native/target/release/audiolens-engine.exe",
  );
  if (values.diagnostic) {
    if (mode !== "hardware" || Object.keys(values).some((k) => !["diagnostic", "count"].includes(k)))
      throw Error("静音诊断与正式测量不可混用");
    const count = Number(values.count ?? 64);
    if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw Error("事务数应为 1 至 10000");
    const { devices, missing } = probe(exe);
    if (
      missing.length ||
      !devices.some((d) => d.kind === "audiooutput" && d.roles.includes("multimedia") && d.probe?.supported)
    )
      return report("BLOCKED", { ...identity, missing: [...missing, "需要兼容的默认多媒体输出"] });
    try {
      const trace = await controlDiagnostic(exe, attempt, count);
      return report(trace.withinCallbackBudget ? "DIAGNOSTIC" : "FAIL", { ...identity, trace });
    } catch (error) {
      return report("FAIL", { ...identity, reason: error.message });
    }
  }
  const cells = selectCells(plan(run, values.machine), mode, values);
  const { devices, missing } = probe(exe);
  const machine = doctor(values.machine);
  write(path.join(attempt, "doctor.json"), machine);
  if (!manifest.candidateId) missing.push("无冻结候选，完成 L00–L10 后执行 live:package -- --release");
  const blocked = machineBlock(manifest.machine, machine, values.machine);
  if (blocked) missing.push(blocked);
  missing.push(...machine.missing);
  const waits = new Set(missing);
  let failed = false,
    invalid = false;
  const entries = cells.map((cell) => {
    const entry = {
      cellId: cell.cellId,
      requirements: cell.requirementIds,
      tests: cell.tests,
      requiredBytes: requiredSpace(cell),
      command: ["node", "scripts/live/measure.mjs", mode, "--machine", cell.machine, "--cell", cell.cellId],
      checks: {},
      status: "BLOCKED",
      missing: [],
    };
    for (const test of cell.tests) {
      const relative = `raw/${cell.cellId}/${test}.json`;
      const file = safe(directory, relative);
      if (!fs.existsSync(file)) {
        entry.missing.push(relative);
        continue;
      }
      if (missing.length) continue;
      if (!["T01", "T02", "T11", "T12"].includes(test)) {
        entry.missing.push(`${test} 独立复核`);
        continue;
      }
      try {
        const result = recomputeCapture(read(file), cell, test, manifest);
        entry.checks[test] = { raw: relative, sha256: hash(file), result };
        if (!result.pass) {
          failed = true;
          if (entry.status !== "INVALID_EVIDENCE") entry.status = "FAIL";
        }
      } catch (error) {
        invalid = true;
        entry.status = "INVALID_EVIDENCE";
        entry.checks[test] = { raw: relative, reason: error.message };
      }
    }
    if (entry.missing.length || missing.length) {
      for (const reason of setupGaps(cell, devices, machine.info.freeBytes)) waits.add(reason);
    } else waits.add("已复算采集子项，仍需独立核对接线、采集时长、原始波形和跨轮证据");
    return entry;
  });
  const status = invalid ? "INVALID_EVIDENCE" : failed ? "FAIL" : "BLOCKED";
  const retry = command.join(" ");
  write(
    path.join(attempt, "BLOCKED_REPORT.md"),
    `# ${mode} · ${status}\n\n${values.machine} 的 ${cells.length} 格，详见 result.json。设备只读探测见 devices.json，硬件登记和版本见 doctor.json。未开启输入或测试音。\n\n${[...waits].map((x) => `- ${x}`).join("\n")}\n\n复测命令 \`${retry}\`\n`,
  );
  report(status, {
    ...identity,
    machine: values.machine,
    fingerprint: machine.fingerprint,
    endpoints: devices.length,
    waits: [...waits],
    retry,
    cells: entries,
  });
}
try {
  await main();
} catch (error) {
  report("INVALID_EVIDENCE", { reason: error.message });
}
