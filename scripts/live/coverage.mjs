// 从原始行和分支命中记录复算，不对各文件百分比取平均，也不信任汇总的 pass 字段。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, read, safe, sha, write } from "./io.mjs";
import { check } from "./verify.mjs";

export function parseLcov(text) {
  const entries = new Map();
  let item;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      const name = line.slice(3).replaceAll("\\", "/");
      check(
        !item && name.startsWith("src/") && !name.includes("..") && !entries.has(name),
        `重复或无效的覆盖文件 ${name}`,
      );
      item = { name, lines: new Map(), branches: new Map(), counters: {} };
    } else if (line.startsWith("DA:") || line.startsWith("BRDA:")) {
      const branch = line.startsWith("BRDA:");
      const raw = line.slice(branch ? 5 : 3).split(",");
      const key = raw.slice(0, -1);
      const hits = raw.at(-1);
      check(
        item &&
          key.length === (branch ? 3 : 1) &&
          key.every((k) => /^\d+$/.test(k)) &&
          Number(key[0]) > 0 &&
          ((branch && hits === "-") || (/^\d+$/.test(hits) && Number.isSafeInteger(+hits))),
        `命中记录无效 ${line}`,
      );
      const dest = branch ? item.branches : item.lines;
      check(!dest.has(key.join()), `重复命中位置 ${item.name} ${key}`);
      dest.set(key.join(), Number(hits) > 0);
    } else if (/^(LF|LH|BRF|BRH):/.test(line)) {
      const [key, value] = line.split(":");
      check(item && !Object.hasOwn(item.counters, key) && /^\d+$/.test(value), `计数无效 ${line}`);
      item.counters[key] = Number(value);
    } else if (line === "end_of_record") {
      check(item, "缺少文件名");
      const stats = {};
      for (const [name, code] of [
        ["lines", "L"],
        ["branches", "BR"],
      ]) {
        const records = item[name];
        const missed = [...records].filter(([, v]) => !v).map(([key]) => key);
        const total = records.size,
          covered = total - missed.length;
        check(
          item.counters[code + "F"] === total && item.counters[code + "H"] === covered,
          `${item.name} ${name} 计数不符`,
        );
        stats[name] = { total, covered, missed };
      }
      entries.set(item.name, stats);
      item = undefined;
    }
  }
  check(!item && entries.size, "缺少完整覆盖记录");
  return entries;
}

export function audit(entries, files, budget) {
  check(files.length && new Set(files).size === files.length, "空清单或重复文件");
  const metrics = {};
  for (const [name, key] of [
    ["lines", "line"],
    ["branches", "branch"],
  ]) {
    let covered = 0,
      total = 0;
    for (const file of files) {
      const hit = entries.get(file)?.[name];
      check(hit, `遗漏文件 ${file}`);
      total += hit.total;
      covered += hit.covered;
    }
    check(total > 0 && Number.isFinite(budget[key]) && budget[key] > 0 && budget[key] <= 1, `${name} 缺少样本或阈值`);
    metrics[name] = {
      total,
      covered,
      ratio: covered / total,
      threshold: budget[key],
      within: covered / total >= budget[key],
    };
  }
  return metrics;
}

function main(name) {
  check(/^studio-regression-[a-zA-Z0-9]+$/.test(name), "请指定 studio-regression-… 归档名");
  const run = findLatestRun();
  const dir = safe(run.directory, `review/${name}`);
  const base = safe(dir, "10/coverage/lcov.info");
  const cmd = read(safe(dir, "10/command.json"));
  const original = read(safe(run.directory, "L00/attempt-1/files.json"));
  const sources = read(safe(dir, "files.json"));
  const capture = read(safe(dir, "START.json"));
  check(
    capture.runId === run.runId &&
      capture.sourceHash === sha(JSON.stringify(sources)) &&
      run.manifest.sourceHash === sha(JSON.stringify(original)),
    "源码清单不符",
  );
  check(
    cmd.task === "test:unit" && cmd.exitCode === 0 && cmd.logSha256 === hash(safe(dir, "10/output.log")),
    "单元测试未通过或日志不符",
  );
  const old = new Map(original);
  const tracked = sources.filter(([k]) => /^src\/.+\.(ts|vue)$/.test(k) && !k.endsWith(".d.ts"));
  const files = tracked.filter(([k]) => !old.has(k)).map(([k]) => k);
  const changed = tracked.filter(([k, v]) => old.has(k) && old.get(k) !== v).map(([k]) => k);
  const entries = parseLcov(fs.readFileSync(base, "utf8"));
  const budget = read(safe(run.directory, "budget.json")).limits.coverage;
  const metrics = audit(entries, files, budget);
  const report = {
    runId: run.runId,
    sourceHash: capture.sourceHash,
    source: `review/${name}/10/coverage/lcov.info`,
    sha256: hash(base),
    createdUtc: now(),
    official: false,
    scope: "与 L00 原始源码比较的新增 src TypeScript 及 Vue 文件。调整过的旧文件和工具脚本另列，不推断完整 T13 通过。",
    status: Object.values(metrics).every((m) => m.within) ? "DIAGNOSTIC" : "FAIL",
    metrics,
    changed,
    unmeasured: ["原有文件新增行", "工具脚本", "Rust 分支和行需独立报告", "关键条件判定表"],
    files: Object.fromEntries(files.map((f) => [f, entries.get(f)])),
  };
  const target = fs.mkdtempSync(safe(run.directory, "review/ts-coverage-"));
  write(path.join(target, "result.json"), report);
  print({ target, source: report.source, status: report.status, count: files.length, metrics });
  if (report.status === "FAIL") process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv[2]);
  } catch (error) {
    print({ status: "INVALID_EVIDENCE", error: error.message });
    process.exitCode = 3;
  }
}
