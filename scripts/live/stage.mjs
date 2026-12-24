import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { files, hash, now, read, root, runs, safe, sha, sourceFiles, write, localTools, print } from "./io.mjs";
import { inspectStage } from "./verify-history.mjs";
import { evidenceReader, linkEvidence } from "./stage-links.mjs";
import { validId } from "./verify.mjs";

const [op, id, ...args] = process.argv.slice(2);
const latest = read(safe(runs, "latest.json"));
if (!validId(latest.runId)) throw Error("运行索引无效");
const dir = safe(runs, latest.runId);
if (hash(safe(dir, "manifest.json")) !== latest.manifestHash) throw Error("清单损坏");
const manifest = read(path.join(dir, "manifest.json"));
if (manifest.runId !== latest.runId || manifest.candidateId !== latest.candidateId) throw Error("运行身份不符");
for (const key of ["requirements", "matrix", "budget", "cells"])
  if (hash(safe(dir, key + ".json")) !== manifest[key + "Hash"]) throw Error("恢复校验失败 " + key);
const req = read(path.join(dir, "requirements.json")),
  stage = req.stages.find((x) => x.id === id);
if (!stage || !/^L\d\d$/.test(id)) throw Error("阶段未知");
const folder = safe(dir, id);
const { current, history, linked } = inspectStage({ directory: dir, manifest }, id, (status, reason) => {
  if (status === "INVALID_EVIDENCE") throw Error(reason);
});
const attemptName = op === "start" ? `attempt-${history.length + 1}` : current.attempt;
const attempt = safe(dir, `${id}/${attemptName}`);
const prefix = `${id}/${attemptName}/`;
// 命令行异步执行期间禁止封存或跨到下一轮。只读保留中断命令，显式 INTERRUPTED 才能收尾。
function assertQuiescent() {
  if (current.status !== "RUNNING") return;
  const base = safe(dir, `${id}/${current.attempt}/commands`);
  if (!fs.existsSync(base)) return;
  for (const name of fs.readdirSync(base)) {
    const cmd = safe(base, name);
    if (fs.existsSync(safe(cmd, "command.json"))) continue;
    if (op === "finish" && args[0] === "INTERRUPTED") {
      const start = safe(cmd, "started.json");
      if (fs.existsSync(start)) {
        const { pid } = read(start);
        if (!Number.isSafeInteger(pid) || pid < 1) throw Error("命令 PID 无效");
        try {
          process.kill(pid, 0);
        } catch (e) {
          if (e.code === "ESRCH") continue;
          throw e;
        }
      } else continue;
    }
    throw Error(`尚无退出回执 ${id}/${current.attempt}/commands/${name}，请等待结束或核实中断`);
  }
}
function assertWritable() {
  if (
    current.status !== "RUNNING" ||
    !fs.existsSync(safe(dir, prefix + "START.json")) ||
    [prefix + "END.json", prefix + "FAILED.json", `${id}/attempt-${history.length + 1}`].some((name) =>
      fs.lstatSync(safe(dir, name), { throwIfNoEntry: false }),
    )
  )
    throw Error("没有可写的阶段尝试");
}
const fingerprint = () => sha(JSON.stringify(sourceFiles()));
function baseline() {
  const base = path.join(attempt, "commands");
  const commands = fs
    .readdirSync(base)
    .sort()
    .map((i) => read(path.join(base, i, "command.json")));
  if (commands.length !== 20) throw Error("缺少原始命令");
  const report = (f) => read(path.join(base, f));
  const unit = report("10/test/unit.json"),
    contract = report("11/test/contract.json"),
    e2e = report("15/test/product-e2e.json");
  const inventory = {};
  for (const [name, r] of Object.entries({ unit, contract }))
    inventory[name] = r.testResults.flatMap((s) =>
      s.assertionResults.map((t) => ({ name: t.fullName, status: t.status })),
    );
  inventory.e2e = fs
    .readFileSync(path.join(attempt, "original-e2e-list.txt"), "utf8")
    .split(/\r?\n/)
    .filter((s) => s.includes("›"))
    .map((name) => ({ name, status: "BLOCKED" }));
  inventory.product = [];
  function visit(s) {
    for (const suite of s.suites ?? []) visit(suite);
    for (const spec of s.specs ?? [])
      inventory.product.push({ name: spec.title, status: spec.ok ? "passed" : "failed" });
  }
  visit(e2e);
  write(path.join(dir, "coverage/original.json"), inventory);
  const tree = read(path.join(attempt, "files.json"));
  const counts = Object.fromEntries(Object.entries(inventory).map(([k, v]) => [k, v.length]));
  const data = {
    ...read(path.join(attempt, "START.json")),
    machine: manifest.machine,
    commands,
    counts,
    lockAndBuild: tree.filter(([n]) => /lock|^config\/|\.config\.|^package\.json|tsconfig/.test(n)),
    exceptions: Object.values(inventory)
      .flat()
      .filter((t) => !["passed", "BLOCKED"].includes(t.status)),
    failed: commands.filter((c) => c.exitCode !== 0),
    performance: report("16/perf/report.json"),
    bench: report("17/perf/bench.json"),
    package: report("20/package.json"),
    blocked: "4173 已被占用，未终止用户进程。H1、H2/A2、手机及听测条件未核实。",
    recovery: `artifacts/live-sandboxes/${manifest.runId}/original`,
  };
  write(path.join(folder, "baseline.json"), data);
  write(
    path.join(folder, "mapping.md"),
    "# 开工映射\n\n规范第 2 节的工作台、播放器、两遍离线链、Agent 及便携入口均存在。宣传片位于 public/samples/audiolens-promo.mp4。新增路径见各次源码索引。\n",
  );
  print(counts);
}
function execute() {
  const env = localTools(),
    cmd = args[0];
  const node = cmd === "npm" || cmd === "node";
  const params =
    cmd === "npm"
      ? [path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args.slice(1)]
      : args.slice(1);
  const commands = path.join(attempt, "commands");
  fs.mkdirSync(commands, { recursive: true });
  // 并发启动的检查不能共享同一毫秒的日志目录。
  const log = fs.mkdtempSync(path.join(commands, `${Date.now()}-`));
  write(path.join(log, "started.json"), { pid: process.pid, startedUtc: now(), command: args });
  assertWritable();
  const fd = fs.openSync(path.join(log, "output.log"), "wx"),
    startedUtc = now(),
    t = performance.now();
  const r = spawnSync(node ? process.execPath : cmd, params, {
    env,
    cwd: root,
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  fs.closeSync(fd);
  const result = {
    command: args,
    startedUtc,
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - t,
    exitCode: r.status,
    log: path.relative(dir, path.join(log, "output.log")).replaceAll("\\", "/"),
    logSha256: hash(path.join(log, "output.log")),
    error: r.error?.message,
  };
  write(path.join(log, "command.json"), result);
  process.stdout.write(fs.readFileSync(path.join(log, "output.log"), "utf8").slice(-2300));
  print(result);
  process.exitCode = r.status ?? 1;
}
function finish() {
  const [status, reason, next] = args;
  if (!["BLOCKED", "FAIL", "INTERRUPTED"].includes(status) || !reason || !next) throw Error("必须记录原因与复测命令");
  assertQuiescent();
  const start = read(path.join(attempt, "START.json"));
  const featureIds = req.features.filter((f) => f.stage === id).map((f) => f.id);
  const outIds = req.outputs.filter((o) => o.stages.includes(id)).map((o) => o.id);
  const pending = [...featureIds, ...outIds];
  const tests = [
    ...new Set([...req.features, ...req.outputs].filter((f) => pending.includes(f.id)).flatMap((f) => f.testIds)),
  ];
  const commands = files(attempt)
    .filter((f) => f.endsWith("command.json"))
    .map((f) => read(path.join(attempt, f)));
  const report = `# ${id} · ${status}\n\n${reason}\n\n关联 ${pending.join("、") || stage.criteria}。测试 ${tests.join("、") || "按原始回归和全局门禁核查"}。\n\n前置阶段 ${stage.requires.join("、") || "无"}。原始输出见本目录 commands。\n\n复测命令 \`${next}\`\n`;
  if (status === "BLOCKED") write(path.join(attempt, "BLOCKED_REPORT.md"), report);
  const listed = files(attempt).map((f) => path.join(attempt, f));
  if (id === "L00") listed.push(path.join(folder, "baseline.json"), path.join(dir, "coverage/original.json"));
  const measure = evidenceReader(dir);
  const evidence = listed.map((f) => measure(path.relative(dir, f).replaceAll("\\", "/")));
  evidence.push(...linked);
  const record = {
    ...start,
    stage: id,
    status,
    endedUtc: now(),
    outputHash: fingerprint(),
    reason,
    next,
    pending,
    tests,
    commands,
    evidence,
  };
  assertWritable();
  assertQuiescent();
  if (fs.existsSync(safe(dir, prefix + "LINKS.json")) !== Boolean(linked.length))
    throw Error("阶段关联已变化，请重新校验");
  write(path.join(attempt, "FAILED.json"), record);
  const resume = path.join(dir, "resume.json");
  const entries = fs.existsSync(resume) ? read(resume).entries : {};
  entries[id] = { status, reason, next, pending, requires: stage.requires };
  write(resume, { runId: manifest.runId, candidateId: manifest.candidateId, unverified: "cells.json", entries }, true);
  write(
    path.join(dir, "report.md"),
    `# AudioLens Live 开发记录\n\n未冻结候选。尚无发布通过结论。\n\n${Object.entries(entries)
      .map(([s, e]) => `## ${s} · ${e.status}\n\n${e.reason}\n\n\`${e.next}\``)
      .join("\n\n")}\n`,
    true,
  );
  print({ id, status, next, evidence: evidence.length });
}
if (op === "start") {
  assertQuiescent();
  const tree = sourceFiles();
  write(path.join(attempt, "START.json"), {
    runId: manifest.runId,
    specHash: manifest.specHash,
    stage: id,
    startedUtc: now(),
    sourceHash: sha(JSON.stringify(tree)),
    requires: stage.requires,
  });
  write(path.join(attempt, "files.json"), tree);
  print({ attempt });
} else {
  assertWritable();
  if (op === "baseline" && id === "L00") baseline();
  else if (op === "link")
    print({ id, attempt: current.attempt, linkedFiles: linkEvidence(dir, prefix, args, assertWritable) });
  else if (op === "exec") execute();
  else if (op === "finish") finish();
  else throw Error("未知操作");
}
