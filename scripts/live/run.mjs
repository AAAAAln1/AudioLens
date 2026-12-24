import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import prettier from "prettier";
import { compile, expand, specHash } from "./matrix.mjs";
import { sha, hash, now, print, read, write, safe, runs, root, doctor, startRun } from "./io.mjs";
import { inspect } from "./verify.mjs";
import { scenarioFile, scenarios } from "./scenarios.mjs";

const {
  values: args,
  positionals: [op],
} = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(
    ["spec", "machine", "run", "candidate", "evidence", "latest", "recompute"].map((k) => [
      k,
      { type: ["latest", "recompute"].includes(k) ? "boolean" : "string" },
    ]),
  ),
});
const names = ["config/live-budget.v1.json", "tests/live/matrix.v1.json"];
async function plan() {
  const file = path.resolve(args.spec ?? "../AudioLens_Live_全功能开发与验收规范.md");
  if (hash(file) !== specHash) throw Error("开发规范散列不符");
  const data = compile(fs.readFileSync(file, "utf8")),
    cells = expand(data),
    scenarioPlan = scenarios(data.requirements);
  const id = args.run ?? startRun(specHash);
  const dir = safe(runs, id),
    attempt = path.join(dir, "L00/attempt-1");
  const original = read(path.join(attempt, "START.json"));
  if (original.runId !== id || original.specHash !== specHash || fs.existsSync(path.join(dir, "manifest.json")))
    throw Error("记录冲突或版本错误");
  const frozen = read(path.join(attempt, "files.json"));
  if (sha(JSON.stringify(frozen)) !== original.sourceHash) throw Error("原始源码索引损坏");
  for (const [f, h] of frozen)
    if (hash(safe(path.join(root, "artifacts/live-sandboxes", id, "original"), f)) !== h)
      throw Error("恢复副本不符 " + f);
  for (const [i, obj] of [data.budget, data.matrix].entries()) {
    const body = await prettier.format(JSON.stringify(obj), { parser: "json", printWidth: 120 });
    if (!fs.existsSync(names[i])) write(names[i], body);
    else if (sha(body) !== hash(names[i])) throw Error("预算或矩阵与规范不符 " + names[i]);
  }
  const machine = doctor(args.machine ?? "H2");
  const manifest = {
    runId: id,
    candidateId: null,
    status: "DEVELOPMENT",
    createdUtc: now(),
    specHash,
    sourceHash: original.sourceHash,
    budgetHash: hash(names[0]),
    matrixHash: hash(names[1]),
    machine,
    permissions: ["隔离副本", "本地文件", "自动测试", "回环服务"],
    sourceExclusions: ["构建输出", "日志", "凭据", "运行时数据"],
    sources: ["AudioLens 0.1.0", "AudioLens Live 1.1", "AudioLens Live 1.2", "自主实现"],
    counts: {
      features: data.requirements.features.length,
      outputs: data.requirements.outputs.length,
      tests: data.requirements.tests.length,
      cells: cells.length,
      K: 360,
      S: 210,
    },
  };
  for (const folder of ["raw", "derived", "review", "coverage"])
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
  for (const [name, content] of [
    [scenarioFile, scenarioPlan],
    ["requirements.json", data.requirements],
    ["cells.json", JSON.stringify(cells)],
    ["budget.json", fs.readFileSync(names[0], "utf8")],
    ["matrix.json", fs.readFileSync(names[1], "utf8")],
  ]) {
    write(path.join(dir, name), content);
  }
  manifest.requirementsHash = hash(path.join(dir, "requirements.json"));
  manifest.cellsHash = hash(path.join(dir, "cells.json"));
  manifest.scenariosHash = hash(path.join(dir, scenarioFile));
  write(path.join(dir, "manifest.json"), manifest);
  write(
    path.join(runs, "latest.json"),
    { runId: id, candidateId: null, manifestHash: hash(path.join(dir, "manifest.json")) },
    true,
  );
  print({ id, counts: manifest.counts, scenarios: scenarioPlan.cases.length, machine: machine.status });
}
try {
  if (op === "plan") await plan();
  else if (op === "doctor") {
    const result = doctor(args.machine);
    print(result);
    if (result.missing.length) process.exitCode = 2;
  } else if (op === "verify" || op === "status") {
    const result = inspect(op, args);
    print(result);
    process.exitCode = result.exitCode;
  } else throw Error("未知命令");
} catch (error) {
  print({ status: "INVALID_EVIDENCE", error: error.message });
  process.exitCode = 3;
}
