import fs from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { commandFor, inspectEvidence } from "./dispatch.mjs";
import { read, safe, sha } from "./io.mjs";
import { recomputeCapture } from "./measurement.mjs";
import {
  recomputeOut08,
  recomputeT04,
  recomputeT08,
  recomputeT09,
  supportsOut08,
  supportsT04,
  supportsT09,
} from "./judges/index.mjs";
import { rejectDerivedFields } from "./judges/errors.mjs";
import { check } from "./verify.mjs";
import { names } from "./verify-history.mjs";

// T14 仅注册 OUT08 间歇播放子项，原 T14 夹具入口仍只用于自测。
const witnessed = { T04: recomputeT04, T08: recomputeT08, T09: recomputeT09, T14: recomputeOut08 };
const judges = {
  T01: (cell) => ["S", "X", "OUT08"].includes(cell.group) && cell.seconds > 0,
  T02: (cell) => cell.group === "RTL" && [1, 2, 3].includes(cell.round),
  T04: supportsT04,
  T09: supportsT09,
  T14: supportsOut08,
  T08: (cell) => /^F(19|2[0-4])$/.test(cell.group) && ["W", "N", "D"].includes(cell.face),
  T11: (cell) => ["S", "X", "OUT08"].includes(cell.group) && cell.seconds > 0,
  T12: (cell) => cell.group === "X" && cell.input === "loop",
};
export function unsupported(cells) {
  const missing = new Set();
  for (const cell of cells) {
    for (const test of cell.tests) {
      if (!Object.hasOwn(judges, test) || !judges[test](cell)) missing.add(test);
    }
  }
  return [...missing].sort();
}

function rejectFixture(row) {
  check(
    !row.fixture &&
      row.official !== false &&
      !["fixture", "simulation"].includes(row.mode) &&
      row.source !== "fixture" &&
      row.kind !== "fixture",
    "fixture 禁止作为正式证据",
  );
}

export function evaluateRaw(test, raw, cell, manifest, report, witnesses) {
  rejectFixture(raw);
  rejectDerivedFields(raw, test);
  for (const key of ["runId", "candidateId", "matrixHash", "specHash", "budgetHash"])
    check(raw[key] === manifest[key], `原始 ${key} 不符`);
  check(raw.cellId === cell.cellId && raw.round === cell.round, "跨格或跨轮拼接");
  check(raw.fingerprint === manifest.machine.fingerprint, "原始指纹不符");
  if (raw.test !== undefined) check(raw.test === test, "判定器输入错位");
  if (raw.sampleRateHz !== undefined && Number.isInteger(cell.rate))
    check(raw.sampleRateHz === cell.rate, "原始采样率不符");
  if (!Object.hasOwn(judges, test) || !judges[test](cell)) return null;
  // 采集校验器将同一个冻结 cell 传给 T01/T12，且约束 T02 的物理路径和短周期。
  // 外部佐证只能由独立复核方提供，不能由待验报告自行填写。
  const judge = witnessed[test];
  const result = judge ? judge(raw, cell, witnesses) : recomputeCapture(raw, cell, test, manifest);
  if (result === null) return null;
  rejectFixture(result);
  if (!report) return result;
  if (test === "T01") {
    let frames = 0;
    for (const sample of raw.samples) {
      check(!Object.hasOwn(sample, "round") || sample.round === cell.round, "回调跨轮");
      frames += sample.frameCount;
    }
    check(frames === report.actualFrames && raw.samples.length === report.sampleCount, "回调帧数或样本量不符");
  }
  if (test === "T02") check(result.markerCount === report.sampleCount, "标记数量不符");
  if (judge) {
    const separate = cell.tests.length > 1 && Object.hasOwn(report.sampleCounts ?? {}, test);
    const count = separate ? report.sampleCounts[test] : report.sampleCount;
    check(result.sampleCount === count, `${test} 样本量不符`);
  }
  if (test === "T12") {
    check(
      raw.expectedFrames === report.expectedFrames && raw.requiredDurationSeconds >= cell.seconds,
      "长稳帧数或时长预算不符",
    );
  }
  return result;
}

function verifyFiles(run, cell, report, command) {
  const { directory, manifest } = run;
  if (command) {
    // dispatch 负责流式散列及物理来源校验，reportHash 仅代表完整性。
    const checked = inspectEvidence(run, cell, command);
    check(checked.reportHash, "缺少已核验报告");
  } else {
    check(
      Array.isArray(report.command) && report.command.length && report.command.every((v) => typeof v === "string" && v),
      "缺少命令",
    );
    const start = Date.parse(report.startedUtc),
      end = Date.parse(report.endedUtc);
    check(
      start >= Date.parse(manifest.createdUtc) &&
        end <= Date.now() &&
        end > start &&
        end - start >= cell.seconds * 1000,
      "证据时间无效",
    );
    check(
      Number.isFinite(report.elapsedMonotonicMs) &&
        report.elapsedMonotonicMs > 0 &&
        report.elapsedMonotonicMs >= cell.seconds * 1000,
      "时长不足",
    );
    check(Number.isSafeInteger(report.sampleCount) && report.sampleCount > 0, "零样本");
    check(
      report.expectedFrames === report.actualFrames &&
        ((Number.isSafeInteger(report.actualFrames) &&
          report.actualFrames > 0 &&
          (!cell.seconds || report.actualFrames >= cell.rate * cell.seconds)) ||
          (!cell.seconds && report.actualFrames === null && report.nonAudioReason)),
      "帧数不符",
    );
  }
  check(Array.isArray(report.rawFiles) && report.rawFiles.length, "缺少原始索引");
  const paths = new Map();
  for (const entry of report.rawFiles) {
    check(
      entry.path.startsWith(`raw/${cell.cellId}/`) && !entry.path.includes("\\") && !paths.has(entry.path),
      "跨格或重复原始文件",
    );
    check(
      typeof entry.tool === "string" &&
        entry.tool.trim() &&
        ["physical", "human", "simulation", "fixture"].includes(entry.source),
      "原始来源或工具无效",
    );
    const file = safe(directory, entry.path);
    if (!command) {
      check(entry.bytes > 0 && fs.statSync(file).size === entry.bytes, "原始长度不符");
      const digest = createHash("sha256");
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.allocUnsafe(65536);
        for (let n; (n = fs.readSync(fd, buf)) > 0; ) digest.update(buf.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
      check(digest.digest("hex") === entry.sha256, "原始散列不符");
    }
    paths.set(entry.path, entry);
  }
  return paths;
}

// 采集可能早于派生报告。已落盘的原始失败仍要保留，不能计为已完成格。
function partial(run, cell, issue) {
  const folder = `raw/${cell.cellId}`;
  for (const name of names(run.directory, folder)) {
    if (!/^T\d\d\.json$/.test(name)) continue;
    const test = name.slice(0, 3);
    try {
      check(cell.tests.includes(test), "冻结格以外的测试");
      const raw = read(safe(run.directory, `${folder}/${name}`));
      const result = evaluateRaw(test, raw, cell, run.manifest, undefined, run.witnesses?.get(cell.cellId));
      if (!result) issue("BLOCKED", `${test} 缺少独立判据`);
      else if (!result.pass) issue("FAIL", `${test} 独立复算未通过`);
    } catch (error) {
      issue("INVALID_EVIDENCE", `${test} ${error.message}`);
    }
  }
}

// 只核对可从独立判定器定位的指标。其余公式或原始区间不能靠自报结论放行。
export function compareMetric(metric, computed) {
  const name = metric.name;
  const [prefix, ...parts] = name.split(".");
  const test = metric.test ?? (/^T\d\d$/.test(prefix) ? prefix : undefined);
  if (!test || !computed.has(test)) return false;
  const result = computed.get(test);
  const key = prefix === test ? parts.join(".") : name;
  let expected;
  if (test === "T11" || Object.hasOwn(witnessed, test)) expected = result.checks.find((c) => c.metric === key);
  if (test === "T01" && Object.hasOwn(result.thresholds, key)) {
    expected = {
      actual: result.statistics[key] ?? result[key],
      threshold: result.thresholds[key],
      operator: key === "max" ? "<" : "<=",
    };
  }
  if (test === "T02" && ["delay.p95", "delay.p99", "delay.max"].includes(key)) {
    const stat = key.slice(6);
    expected = { actual: result.delay[stat], threshold: result.thresholds.physical[stat], operator: "<=" };
  }
  if (test === "T12" && ["durationSeconds", "gaps", "duplicates", "frameDifference"].includes(key)) {
    expected = {
      actual: key === "frameDifference" ? Math.abs(result.actualFrames - result.expectedFrames) : result[key],
      threshold: result.thresholds[key],
      operator: key === "durationSeconds" ? ">=" : "<=",
    };
  }
  if (!expected) return false;
  check(
    metric.actual === expected.actual &&
      metric.threshold === expected.threshold &&
      metric.direction === expected.operator,
    `${test} ${key} 指标与复算不一致`,
  );
  return true;
}

export function verifyCell(run, cell, issue) {
  const { directory, manifest } = run;
  const { cellId } = cell;
  const report = read(safe(directory, `derived/${cellId}.json`));
  rejectFixture(report);
  for (const key of ["runId", "candidateId", "specHash", "matrixHash", "budgetHash"])
    check(report[key] === manifest[key], `证据 ${key} 不符`);
  check(report.cellId === cellId && equal(report.requirementIds, cell.requirementIds), "格或需求不符");
  check(report.fingerprint === manifest.machine.fingerprint && report.machine === cell.machine, "机器或指纹不符");
  if (["PENDING", "BLOCKED", "INTERRUPTED", "FAIL"].includes(report.status)) {
    issue(report.status === "FAIL" ? "FAIL" : "BLOCKED", report.reason || report.status);
    partial(run, cell, issue);
    return;
  }
  check(
    report.status === "PASS" && report.exitCode === 0 && !["skip", "todo", "only", "xfail"].some((k) => report[k]),
    "完成状态或退出码不符",
  );
  const command = commandFor(cell, manifest.machine.machine);
  const paths = verifyFiles(run, cell, report, command);
  for (const name of names(directory, `raw/${cellId}`)) {
    if (/^T\d\d\.json$/.test(name))
      check(
        cell.tests.includes(name.slice(0, 3)) && paths.has(`raw/${cellId}/${name}`),
        "未索引或多余的判定输入 " + name,
      );
  }
  if (!command) issue("BLOCKED", `缺少 ${cell.group} 独立命令与场景断言`);
  const computed = new Map();
  for (const test of cell.tests) {
    try {
      const relative = `raw/${cellId}/${test}.json`;
      const entry = paths.get(relative);
      check(entry, `缺少 ${relative}`);
      const source = test === "T04" ? "human" : "physical";
      check(entry.source === source, `原始来源必须为 ${source}，fixture 或模拟输入不可代替正式采集`);
      const bytes = fs.readFileSync(safe(directory, relative));
      check(sha(bytes) === entry.sha256, "判定输入散列不符");
      const result = evaluateRaw(
        test,
        JSON.parse(bytes.toString("utf8")),
        cell,
        manifest,
        report,
        run.witnesses?.get(cellId),
      );
      if (!result) {
        issue("BLOCKED", `${test} 缺少独立判据`);
        continue;
      }
      computed.set(test, result);
      if (!result.pass) issue("FAIL", `${test} 独立复算未通过`);
      const capture = report.checks?.[test];
      if (capture)
        check(
          capture.raw === relative && capture.sha256 === entry.sha256 && equal(result, capture.result),
          "采集判定与复算不一致",
        );
      if (report.results?.[test] !== undefined) check(equal(result, report.results[test]), "派生判定与复算不一致");
      else if (!capture) issue("BLOCKED", `${test} 缺少可比对的 derived.checks 或 results`);
    } catch (error) {
      issue("INVALID_EVIDENCE", `${test} ${error.message}`);
    }
  }
  check(
    typeof report.judgeVersion === "string" &&
      report.judgeVersion &&
      Array.isArray(report.metrics) &&
      report.metrics.length,
    "缺少判定器版本或指标",
  );
  for (const metric of report.metrics) {
    check(
      metric.name &&
        metric.unit &&
        metric.formulaVersion &&
        metric.direction &&
        Number.isFinite(metric.threshold) &&
        Number.isFinite(metric.actual) &&
        metric.rawRange,
      "指标字段不完整",
    );
    if (!compareMetric(metric, computed)) issue("BLOCKED", `指标 ${metric.name} 缺少可核对的独立公式`);
  }
}

export function collectCells(run, expected, seen, issue, claimed = new Set(seen)) {
  const { directory, manifest } = run;
  const raw = new Set(names(directory, "raw"));
  for (const name of names(directory, "derived")) {
    const id = name.slice(0, -5);
    const cell = expected.get(id);
    const detail = (status, reason) => issue(status, `${id} ${reason}`);
    try {
      check(name.endsWith(".json") && cell && !claimed.has(id), "未知或重复 ID");
      check((cell.machine === "adapter" ? "H2" : cell.machine) === manifest.machine.machine, "跨机替代格");
      seen.add(id);
      claimed.add(id);
      raw.delete(id);
      verifyCell(run, cell, detail);
    } catch (error) {
      detail("INVALID_EVIDENCE", error.message);
    }
  }
  for (const id of raw) {
    const cell = expected.get(id);
    if (!cell || claimed.has(id) || (cell.machine === "adapter" ? "H2" : cell.machine) !== manifest.machine.machine) {
      issue("INVALID_EVIDENCE", `${id} 未知、重复或跨机原始格`);
      continue;
    }
    claimed.add(id);
    issue("BLOCKED", `${id} 缺少 derived`);
    partial(run, cell, (status, reason) => issue(status, `${id} ${reason}`));
  }
}
