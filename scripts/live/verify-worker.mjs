import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { compile, expand, specHash } from "./matrix.mjs";
import { exitCode, verifyCandidate } from "./dispatch.mjs";
import { hash, read, root, runs, safe, sha } from "./io.mjs";
import { check, digest, validId } from "./verify.mjs";
import { dispatchHistory, names, stageHistory } from "./verify-history.mjs";
import { collectCells, unsupported } from "./verify-cells.mjs";
import { checkScenarioPlan, inspectScenarios, scenarios } from "./scenarios.mjs";
import { requireOutputs, selfTest } from "./verify-selftest.mjs";

function reference() {
  const file = path.resolve(root, "../AudioLens_Live_全功能开发与验收规范.md");
  const bytes = fs.readFileSync(file);
  check(sha(bytes) === specHash, "开发规范散列不符");
  const data = compile(bytes.toString("utf8"));
  const cells = expand(data);
  const counts = { features: 36, outputs: 8, tests: 14, cells: cells.length, K: 360, S: 210 };
  return {
    ...data,
    scenarios: null,
    cells,
    counts,
    matrixHash: hash(path.join(root, "tests/live/matrix.v1.json")),
    budgetHash: hash(path.join(root, "config/live-budget.v1.json")),
  };
}

function frozen(run, ref) {
  const { directory, manifest: m } = run;
  check(
    validId(m.runId) &&
      m.specHash === specHash &&
      digest(m.sourceHash) &&
      Date.parse(m.createdUtc) <= Date.now() &&
      !m.fixture,
    "清单身份、规范或日期无效",
  );
  const load = (k) => read(safe(directory, k + ".json"));
  const requirements = load("requirements"),
    cells = load("cells");
  requireOutputs(requirements, cells);
  if ("scenariosHash" in m) ref.scenarios ??= scenarios(ref.requirements);
  checkScenarioPlan(run, ref.scenarios);
  check(equal(requirements, ref.requirements), "冻结需求、OUT 分支或追溯关系与规范不符");
  check(equal(cells, ref.cells) && equal(m.counts, ref.counts), "完整矩阵重新展开不符，存在缺格、重复或替代格");
  for (const key of ["requirements", "cells", "matrix", "budget"]) {
    check(hash(safe(directory, key + ".json")) === m[key + "Hash"], "冻结散列不符 " + key);
    if (key === "matrix" || key === "budget")
      check(m[key + "Hash"] === ref[key + "Hash"] && equal(load(key), ref[key]), "当前预算或矩阵有变 " + key);
  }
}

function openRun(directory) {
  check(!fs.lstatSync(directory).isSymbolicLink(), "运行目录不能为链接");
  const file = safe(directory, "manifest.json");
  const bytes = fs.readFileSync(file);
  return { directory, manifest: JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")), manifestHash: sha(bytes) };
}

function loadRuns(selection) {
  const { directory, candidateId, runId, manifestHash } = selection;
  const direct = fs.existsSync(safe(directory, "manifest.json"));
  check(!fs.lstatSync(directory).isSymbolicLink(), "证据目录不能为链接");
  const list = direct
    ? [openRun(directory)]
    : fs
        .readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => openRun(safe(directory, entry.name)));
  check(list.length, "证据目录没有运行清单");
  const ids = new Set();
  for (const run of list) {
    const m = run.manifest;
    check(
      m.candidateId === candidateId && (!runId || (runId === m.runId && manifestHash === run.manifestHash)),
      "候选或索引清单不匹配",
    );
    check(validId(m.runId) && !ids.has(m.runId), "重复或非法 runId " + m.runId);
    ids.add(m.runId);
  }
  return list;
}

function provenance(list, ref, issue) {
  const { candidateId } = list[0].manifest;
  const release = safe(root, `release/live/${candidateId}`);
  const meta = read(safe(release, "candidate.json"));
  check(
    validId(meta.runId) && validId(meta.parentRunId) && meta.parentRunId !== meta.runId && meta.status === "UNVERIFIED",
    "候选来源无效",
  );
  const origin = list.find((r) => r.manifest.runId === meta.runId);
  check(origin, `候选索引或证据集合缺少打包运行 ${meta.runId}`);
  const m = origin.manifest;
  check(m.candidateId === candidateId && m.parentRunId === meta.parentRunId, "发行来源与父运行不匹配");
  verifyCandidate(origin);
  const build = read(safe(release, "build-inputs.json"));
  check(
    build.sourceHash === m.sourceHash && build.engineHash === hash(safe(release, "windows-local/audiolens-engine.exe")),
    "构建来源或引擎不符",
  );
  const fingerprints = new Map(),
    machines = new Map();
  for (const run of list) {
    const item = run.manifest;
    check(
      item.status === "UNVERIFIED" && Date.parse(item.createdUtc) >= Date.parse(m.createdUtc),
      "旧证据或未冻结运行",
    );
    for (const key of [
      "parentRunId",
      "candidateId",
      "sourceHash",
      "checksumsHash",
      "scenariosHash",
      "requirementsHash",
      "cellsHash",
      "budgetHash",
      "matrixHash",
    ])
      check(item[key] === m[key], `跨机 ${key} 不符`);
    check(sha(JSON.stringify(read(safe(run.directory, "files.json")))) === m.sourceHash, "跨机源码索引不符");
    const { machine, fingerprint, tools, status, missing } = item.machine;
    check(validId(machine) && digest(fingerprint), "机器指纹缺失");
    check(
      (!fingerprints.has(fingerprint) || fingerprints.get(fingerprint) === machine) &&
        (!machines.has(machine) || machines.get(machine) === fingerprint),
      "跨机指纹冲突",
    );
    fingerprints.set(fingerprint, machine);
    machines.set(machine, fingerprint);
    if (status !== "READY" || missing?.length !== 0 || tools?.node !== "v22.19.0")
      issue("BLOCKED", `${machine} 设备或工具未就绪`);
    const proof = safe(runs, `machines/${machine}.json`);
    if (!fs.existsSync(proof)) issue("BLOCKED", `${machine} 缺少独立机器登记`);
    else {
      const registered = read(proof);
      check(registered.fingerprint === fingerprint, `${machine} 机器登记指纹不符`);
      if (
        !registered.wiring?.includes("A1") ||
        (machine === "H2" &&
          (!registered.wiring.includes("A2") || !(registered.periodMs > 0 && registered.periodMs <= 5)))
      )
        issue("BLOCKED", `${machine} 接线或周期读回未核验`);
    }
  }
  const parentId = meta.parentRunId;
  const parent = openRun(safe(runs, parentId));
  frozen(parent, ref);
  check(
    parent.manifest.runId === parentId &&
      parent.manifest.status === "DEVELOPMENT" &&
      parent.manifest.candidateId === null &&
      Date.parse(parent.manifest.createdUtc) <= Date.parse(m.createdUtc),
    "父运行身份或时间无效",
  );
  for (const key of ["requirementsHash", "cellsHash", "matrixHash", "budgetHash", "scenariosHash"])
    check(parent.manifest[key] === m[key], `父运行 ${key} 不符`);
  return { origin, parent: { ...parent, candidateSource: m.sourceHash } };
}

function inspect({ selection, op, recompute }) {
  const issues = [];
  const issue = (status, reason) => issues.push({ status, reason });
  const list = loadRuns(selection);
  const ref = reference();
  for (const run of list) frozen(run, ref);
  const stages = ref.requirements.stages;
  const result = { runIds: list.map((r) => r.manifest.runId), planned: ref.cells.length, reported: 0, issues };
  result.stageDetails = {};
  if (selection.development) {
    check(op === "status" && list[0].manifest.status === "DEVELOPMENT", "非开发索引");
    result.stages = stageHistory(list[0], stages, issue, result.stageDetails);
  } else {
    const { origin, parent } = provenance(list, ref, issue);
    result.runId = origin.manifest.runId;
    result.parentRunId = parent.manifest.runId;
    result.stages = {
      ...stageHistory(parent, stages.slice(0, 11), issue, result.stageDetails),
      ...stageHistory(origin, stages.slice(11), issue, result.stageDetails),
    };
    for (const run of list) {
      if (run !== origin) {
        const remote = stageHistory(run, stages, issue);
        for (const [id, state] of Object.entries(remote))
          if (!["PENDING", "PASS"].includes(state)) issue("BLOCKED", `${run.manifest.runId} ${id} ${state}`);
      }
      try {
        dispatchHistory(run, issue);
      } catch (error) {
        issue("INVALID_EVIDENCE", `${run.manifest.runId} ${error.message}`);
      }
    }
  }
  for (const { id, requires } of stages) {
    if (result.stages[id] !== "PASS") continue;
    const unmet = requires.filter((dep) => result.stages[dep] !== "PASS");
    if (unmet.length) issue("INVALID_EVIDENCE", `${id} 通过但前置阶段未通过 ${unmet.join("、")}`);
  }
  if (op === "status") {
    result.reported = list.reduce((n, r) => n + names(r.directory, "derived").length, 0);
    const invalid = issues.some((i) => i.status === "INVALID_EVIDENCE");
    return {
      ...result,
      status: invalid ? "INVALID_EVIDENCE" : selection.development ? "DEVELOPMENT" : "UNVERIFIED",
      exitCode: invalid ? 3 : 0,
    };
  }
  for (const [id, state] of Object.entries(result.stages))
    if (id !== "L12" && state !== "PASS") issue("BLOCKED", `${id} ${state}`);
  const expected = new Map(ref.cells.map((c) => [c.cellId, c]));
  const seen = new Set();
  if (ref.scenarios) result.scenarios = inspectScenarios(list, ref.scenarios, issue);
  else issue("BLOCKED", "旧运行未冻结 1.2 场景，听01–08、说01–02 全部未验证");
  if (!recompute) issue("BLOCKED", "缺少 --recompute");
  else {
    try {
      selfTest();
    } catch (error) {
      issue("FAIL", error.message);
    }
    const claimed = new Set();
    for (const run of list) collectCells(run, expected, seen, issue, claimed);
    result.reported = seen.size;
    const missing = ref.cells.filter((c) => !seen.has(c.cellId));
    if (missing.length) {
      const out = [...new Set(missing.map((c) => c.group).filter((g) => g.startsWith("OUT")))];
      issue(
        seen.size || result.stages.L11 === "PASS" ? "INVALID_EVIDENCE" : "BLOCKED",
        `缺格 ${missing.length}，首格 ${missing[0].cellId}，缺少 ${out.join("、")}`,
      );
    }
  }
  issue(
    "BLOCKED",
    `缺少完整独立判据 ${unsupported(ref.cells).join("、")}，T11/T12 仅覆盖资源与帧等子项，OUT 专项断言及指标区间尚未独立核验`,
  );
  issue("BLOCKED", "L12 待独立复核，缺少可核验的逐格重跑对照、干净安装、授权及回滚验证");
  if (result.stages.L12 === "PASS") issue("INVALID_EVIDENCE", "未完成独立复核却已写入 L12 END");
  const code = exitCode(issues.map((i) => i.status));
  return { ...result, status: [null, "FAIL", "BLOCKED", "INVALID_EVIDENCE"][code], exitCode: code };
}

let result;
try {
  result = inspect(JSON.parse(fs.readFileSync(0, "utf8")));
} catch (error) {
  result = { status: "INVALID_EVIDENCE", exitCode: 3, error: error.message };
}
process.stdout.write(JSON.stringify(result));
process.exitCode = result.exitCode;
