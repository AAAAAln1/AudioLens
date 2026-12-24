import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { expand } from "./matrix.mjs";
import {
  CANDIDATE_SCHEMA,
  expectedReleaseInputs,
  freezeCandidate,
  missingSurfaceInputs,
  sourceManifestEntries,
} from "./candidate.mjs";
import { hash, now, read, root, safe, sha, write } from "./io.mjs";

const digest = /^[a-f0-9]{64}$/;
const check = (valid, reason) => {
  if (!valid) throw Error(reason);
};

export function plan(run, machine) {
  const load = (name) => read(safe(run.directory, name + ".json"));
  const requirements = load("requirements");
  const matrix = load("matrix");
  const cells = expand({ requirements, matrix });
  check(
    requirements.features.length === 36 && requirements.outputs.length === 8 && requirements.tests.length === 14,
    "需求或测试不完整",
  );
  check(cells.length === run.manifest.counts.cells && equal(cells, load("cells")), "重新展开与冻结格不一致");
  return cells.filter(
    (cell) => cell.machine === machine || (machine === "H2" && cell.group === "K" && cell.machine === "adapter"),
  );
}

export function commandFor(cell, machine) {
  if (cell.machine !== machine) return null;
  // expand 不导出 sub。功能场景的 tests 只代表追溯关系。
  let mode;
  if (cell.group === "S") mode = "bench";
  if (cell.group === "X" && cell.input === "loop" && cell.tests.includes("T12")) mode = "soak";
  if (cell.group === "RTL" && cell.tests.includes("T02")) mode = "hardware";
  return mode
    ? [process.execPath, "scripts/live/measure.mjs", mode, "--machine", machine, "--cell", cell.cellId]
    : null;
}

export function verifyCandidate({ directory, manifest }, base = root, sources = sourceManifestEntries) {
  const { candidateId, sourceHash, runId } = manifest;
  check(digest.test(candidateId), "候选 ID 无效");
  const release = safe(base, `release/live/${candidateId}`);
  const file = (name) => safe(release, name);
  const meta = read(file("candidate.json"));
  check(
    meta.schema === CANDIDATE_SCHEMA &&
      meta.runId === runId &&
      meta.sourceHash === sourceHash &&
      meta.candidateId === candidateId,
    "发行候选身份不匹配",
  );
  const entries = read(safe(directory, "files.json"));
  check(sha(JSON.stringify(entries)) === sourceHash && equal(entries, sources()), "源码与冻结候选不一致，需重新打包");
  const surfaces = expectedReleaseInputs(base).map((item) => ({ ...item, directory: file(item.name) }));
  check(!missingSurfaceInputs(surfaces).length, "发行物缺少必要文件");
  const docs = ["README.zh-CN.md", "ROLLBACK.md", "build-inputs.json"].map((name) => [name, hash(file(name))]);
  const frozen = freezeCandidate({
    manifest,
    surfaces,
    sourceEntries: [...entries, ...docs],
    requirements: safe(directory, "requirements.json"),
    matrix: safe(directory, "matrix.json"),
    budget: safe(directory, "budget.json"),
  });
  check(frozen.candidateId === candidateId, "重算候选 ID 不符");
  const names = Object.fromEntries(surfaces.map((s) => [s.id, s.name]));
  const checksums = Object.fromEntries([
    ...docs,
    ...frozen.files.map((f) => [`${names[f.surface]}/${f.path}`, f.sha256]),
  ]);
  check(
    hash(file("checksums.json")) === manifest.checksumsHash && equal(checksums, read(file("checksums.json"))),
    "候选文件散列不符",
  );
}

export function machineBlock(frozen, live, machine) {
  if (
    !digest.test(frozen?.fingerprint) ||
    frozen.machine !== machine ||
    live?.machine !== machine ||
    live.fingerprint !== frozen.fingerprint
  )
    return "本机与冻结机器指纹不符，核对设备、驱动并重跑 live:doctor";
  if (
    live.status !== "READY" ||
    live.missing?.length !== 0 ||
    frozen.status !== "READY" ||
    frozen.missing?.length !== 0
  )
    return `核验 A1 接线${machine === "H2" ? "、A2 独立双通道采集及短周期读回" : ""}，重新冻结就绪机器。${live.missing?.join("、") ?? ""}`;
  if (!equal(frozen.tools, live.tools) || !live.tools) return "工具版本与冻结记录不一致";
  return null;
}

// 长稳录音可能超过 Buffer 上限，按块核验。
function rawHash(file) {
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const h = createHash("sha256");
  try {
    for (let n; (n = fs.readSync(fd, buffer)) > 0; ) h.update(buffer.subarray(0, n));
    return h.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectEvidence({ directory, manifest }, cell, command) {
  const file = safe(directory, `derived/${cell.cellId}.json`);
  if (!fs.existsSync(file)) return { status: "BLOCKED", reason: "缺少逐格 derived 及原始证据" };
  const report = read(file);
  for (const key of ["runId", "candidateId", "specHash", "matrixHash", "budgetHash"])
    check(manifest[key] && report[key] === manifest[key], `证据 ${key} 不符`);
  check(report.cellId === cell.cellId && equal(report.requirementIds, cell.requirementIds), "格或需求不符");
  if (report.machine !== undefined) check(report.machine === cell.machine, "证据机器不符");
  if (report.fingerprint !== undefined) check(report.fingerprint === manifest.machine?.fingerprint, "采集指纹不符");
  if (report.status === "FAIL") return { status: "FAIL", reason: "测量报告失败" };
  if (["BLOCKED", "INTERRUPTED"].includes(report.status)) return { status: report.status, reason: report.reason };
  check(report.status === "PASS" && report.exitCode === 0 && !report.fixture, "完成状态或退出码不符");
  check(equal(report.command, command) || equal(report.command, ["node", ...command.slice(1)]), "命令不符");
  const start = Date.parse(report.startedUtc),
    end = Date.parse(report.endedUtc);
  check(start >= Date.parse(manifest.createdUtc) && end > start && end <= Date.now(), "证据时间无效");
  check(
    Number.isFinite(report.elapsedMonotonicMs) &&
      report.elapsedMonotonicMs > 0 &&
      report.elapsedMonotonicMs >= cell.seconds * 1000 &&
      end - start >= cell.seconds * 1000,
    "时长不足",
  );
  check(
    Number.isSafeInteger(report.sampleCount) && report.sampleCount >= (cell.group === "RTL" ? 1000 : 1),
    "样本不足",
  );
  check(
    Number.isSafeInteger(report.actualFrames) &&
      report.actualFrames > 0 &&
      report.actualFrames === report.expectedFrames &&
      report.actualFrames >= cell.rate * cell.seconds,
    "帧数不符",
  );
  check(
    Array.isArray(report.metrics) && report.metrics.length && Array.isArray(report.rawFiles) && report.rawFiles.length,
    "缺失指标或原始文件",
  );
  const seen = new Set();
  let physical = false;
  for (const raw of report.rawFiles) {
    check(raw.path?.startsWith(`raw/${cell.cellId}/`) && !seen.has(raw.path), "原始文件跨格或重复");
    seen.add(raw.path);
    const source = safe(directory, raw.path);
    const stat = fs.statSync(source);
    check(
      stat.isFile() && raw.bytes > 0 && stat.size === raw.bytes && rawHash(source) === raw.sha256,
      "原始证据长度或散列不符",
    );
    check(raw.tool && ["physical", "fixture", "human"].includes(raw.source), "采集工具或来源不符");
    physical ||= raw.source === "physical";
  }
  check(physical, "缺少物理采集");
  // 文件完整性不能证明阈值通过，留给独立复算工具。
  return { status: "BLOCKED", reason: "原始文件已核验，待独立逐格复算", reportHash: hash(file) };
}

export const localChecks = {
  unit: [process.execPath, "node_modules/vitest/vitest.mjs", "run", "tests/unit/live", "--no-cache"],
  contract: [
    process.execPath,
    "node_modules/vitest/vitest.mjs",
    "run",
    "--config",
    "vitest.contract.config.ts",
    "tests/contract/live",
    "--no-cache",
  ],
  // 启动器和桌面测试都必须独占真实的默认命名管道。
  judges: [
    process.execPath,
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=1",
    "tests/live/*.test.mjs",
    "tests/live/judges/*.test.mjs",
  ],
};

export function exitCode(statuses) {
  if (statuses.includes("INVALID_EVIDENCE")) return 3;
  if (statuses.includes("FAIL")) return 1;
  return 2; // 本机子集无权给出发布 PASS。
}

function save(dir, name, value) {
  const body = JSON.stringify(value) + "\n";
  const file = `${name}-${sha(body)}.json`;
  const tmp = path.join(dir, `${name}.tmp`);
  write(tmp, body);
  fs.renameSync(tmp, path.join(dir, file));
  return file;
}

function history(dir, identity) {
  const previous = new Map();
  const attempts = fs
    .readdirSync(dir)
    .filter((name) => /^attempt-\d+$/.test(name))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
  for (const attempt of attempts) {
    const folder = safe(dir, attempt);
    const logs = [];
    for (const name of fs
      .readdirSync(folder)
      .filter((file) => file.endsWith(".json"))
      .sort()) {
      const file = safe(folder, name);
      check(name.endsWith(`-${hash(file)}.json`), `调度记录散列不符 ${attempt}/${name}`);
      const record = read(file);
      if (name.startsWith("summary-")) {
        check(
          record.manifestHash === identity.manifestHash && equal(record.logs, logs),
          `调度日志缺失或运行不符 ${attempt}`,
        );
        continue;
      }
      logs.push(name);
      check(equal(record.identity, identity), "调度记录与本次运行不匹配");
      const old = previous.get(record.id);
      if (!["FAIL", "INVALID_EVIDENCE"].includes(old?.status)) previous.set(record.id, record);
    }
  }
  return { previous, next: Number(attempts.at(-1)?.slice(8) ?? 0) + 1 };
}

export function dispatch({ run, cells, machine, resume, block, execute, developmentKey, notify = () => {} }) {
  const { directory, manifest } = run;
  const identity = {
    runId: run.runId,
    candidateId: manifest.candidateId,
    machine,
    manifestHash: sha(JSON.stringify(manifest)),
  };
  const base = safe(directory, `review/dispatch/${machine}`);
  fs.mkdirSync(base, { recursive: true });
  const { previous, next } = history(base, identity);
  const attempt = `attempt-${next}`;
  const dir = safe(base, attempt);
  fs.mkdirSync(dir);
  const retry = `npm.cmd run live:all -- --machine ${machine} --resume --run ${run.runId}`;
  const startedUtc = now();
  let launched = 0;
  const logs = [];
  function launch(id, command, cell) {
    const entry = { identity, id, attempt, command, startedUtc: now(), status: "RUNNING" };
    const old = previous.get(id);
    if (old) entry.previous = { attempt: old.attempt, status: old.status === "RUNNING" ? "INTERRUPTED" : old.status };
    const index = String(++launched).padStart(5, "0");
    logs.push(save(dir, `${index}-start`, entry));
    let result;
    try {
      result = execute(command);
    } catch (error) {
      result = { error };
    }
    const { status: code, signal, error, stdout, stderr } = result;
    Object.assign(entry, { exitCode: code ?? null, signal, stdout, stderr, endedUtc: now(), reason: error?.message });
    if (signal) entry.status = "INTERRUPTED";
    else if (error || code === null || code === undefined || (cell && code === 2)) {
      entry.status = "BLOCKED";
      entry.reason ??= stderr?.trim() || stdout?.trim() || "测量依赖未就绪，检查设备授权及接线";
    } else if (cell && code === 3) entry.status = "INVALID_EVIDENCE";
    else if (code !== 0) entry.status = "FAIL";
    else if (!cell) entry.status = "PASS";
    else Object.assign(entry, inspect(cell, command));
    logs.push(save(dir, `${index}-stop`, entry));
    return entry;
  }
  function inspect(cell, command) {
    try {
      return inspectEvidence(run, cell, command);
    } catch (error) {
      return { status: "INVALID_EVIDENCE", reason: error.message };
    }
  }
  const local = {};
  if (!manifest.candidateId && developmentKey) {
    for (const [name, command] of Object.entries(localChecks)) {
      const id = `development/${developmentKey}/${name}`;
      const old = previous.get(id);
      local[name] = old?.status === "FAIL" || (resume && old?.status === "PASS") ? old : launch(id, command);
    }
  }
  const entries = {};
  const waits = new Set();
  for (const cell of cells) {
    const id = cell.cellId;
    const command = commandFor(cell, machine);
    const old = previous.get(id);
    let item;
    if (["FAIL", "INVALID_EVIDENCE"].includes(old?.status)) item = old;
    else if (!manifest.candidateId || block)
      item = { status: "BLOCKED", reason: block || "完成 live:package --release 冻结候选" };
    else if (!command)
      item = {
        status: "BLOCKED",
        reason: cell.group === "K" ? "缺少逐格 K adapter 数值与独立参考证据" : "待接入对应场景的逐格实测与审批",
      };
    else if (old?.reportHash || fs.existsSync(safe(directory, `derived/${id}.json`))) {
      item = inspect(cell, command);
      if (old?.reportHash && item.reportHash !== old.reportHash)
        item = { status: "INVALID_EVIDENCE", reason: "已记录报告被修改或删除" };
      else if (!item.reportHash && ["INTERRUPTED", "BLOCKED"].includes(item.status)) item = launch(id, command, cell);
      if (!item.attempt && !old?.reportHash) {
        item = { ...item, identity, id, attempt, command };
        logs.push(save(dir, `observed-${sha(id)}`, item));
      }
    } else item = launch(id, command, cell);
    const { status, reason, attempt: sourceAttempt, reportHash } = item;
    entries[id] = { status, reason, command, sourceAttempt, reportHash };
    if (status === "BLOCKED" && command && !waits.has(cell.group)) {
      waits.add(cell.group);
      notify({ cellId: id, reason: reason || item.stderr || item.stdout, retry });
    }
  }
  const statuses = [...Object.values(entries), ...Object.values(local)].map((item) => item.status);
  const code = exitCode(statuses);
  const summary = {
    ...identity,
    attempt,
    startedUtc,
    endedUtc: now(),
    retry,
    resumed: Boolean(resume),
    planned: cells.length,
    launched,
    status: [null, "FAIL", "BLOCKED", "INVALID_EVIDENCE"][code],
    exitCode: code,
    block,
  };
  const file = save(dir, "summary", { ...summary, logs: logs.sort(), local, entries });
  return { ...summary, index: `review/dispatch/${machine}/${attempt}/${file}` };
}
