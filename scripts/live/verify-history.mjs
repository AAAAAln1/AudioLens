import fs from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { hash, read, safe, sha } from "./io.mjs";
import { check, digest } from "./verify.mjs";
import { evidenceReader, verifyLinks } from "./stage-links.mjs";

export function names(directory, relative) {
  const folder = safe(directory, relative);
  if (!fs.existsSync(folder)) return [];
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .map((entry) => {
      check(!entry.isSymbolicLink(), `证据含链接 ${relative}/${entry.name}`);
      return entry.name;
    })
    .sort();
}

function attempts(directory, folder) {
  const list = names(directory, folder)
    .filter((n) => n.startsWith("attempt-"))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
  check(
    list.every((n, i) => n === `attempt-${i + 1}`),
    `${folder} 尝试编号缺失或无效`,
  );
  return list;
}

function stageAttempt({ directory, manifest, candidateSource }, id, attempt, latest) {
  const prefix = `${id}/${attempt}/`;
  const load = (name) => read(safe(directory, prefix + name));
  const start = load("START.json");
  const bound = (row) =>
    row.runId === manifest.runId &&
    row.specHash === manifest.specHash &&
    row.stage === id &&
    (row.candidateId === undefined || row.candidateId === manifest.candidateId);
  check(bound(start) && Date.parse(start.startedUtc) <= Date.now(), "START 身份或时间不符");
  check(sha(JSON.stringify(load("files.json"))) === start.sourceHash, "阶段源码索引不符");
  if (id === "L00" && attempt === "attempt-1")
    check(start.sourceHash === manifest.sourceHash, "L00 原始源码与清单不符");
  if (manifest.candidateId)
    check(
      start.sourceHash === manifest.sourceHash && Date.parse(start.startedUtc) >= Date.parse(manifest.createdUtc),
      "阶段源码或时间偏离候选",
    );
  const linked = verifyLinks(directory, prefix);
  const detail = { attempt, startedUtc: start.startedUtc, linkedFiles: linked.length };
  const logs = ["END.json", "FAILED.json"].filter((file) =>
    fs.lstatSync(safe(directory, prefix + file), { throwIfNoEntry: false }),
  );
  if (!logs.length) return { ...detail, status: latest ? "RUNNING" : "INTERRUPTED", linked };
  check(logs.length === 1, "END 与 FAILED 冲突");
  const end = load(logs[0]);
  check(
    bound(end) &&
      end.startedUtc === start.startedUtc &&
      end.sourceHash === start.sourceHash &&
      Date.parse(end.endedUtc) >= Date.parse(start.startedUtc) &&
      Date.parse(end.endedUtc) <= Date.now(),
    "阶段结束身份或时间不符",
  );
  check(
    ["PASS", "FAIL", "BLOCKED", "INTERRUPTED", "INVALID_EVIDENCE"].includes(end.status) &&
      (end.status === "PASS") === (logs[0] === "END.json"),
    "阶段状态冲突",
  );
  check(Array.isArray(end.evidence) && end.evidence.length, "阶段证据为空");
  const seen = new Set();
  const external = new Map(linked.map((entry) => [entry.path, entry]));
  const measure = evidenceReader(directory);
  for (const entry of end.evidence) {
    if (linked.length) {
      const baseline = id === "L00" && ["L00/baseline.json", "coverage/original.json"].includes(entry.path);
      check(
        entry.path.startsWith(prefix) || baseline || external.has(entry.path),
        "阶段证据超出关联范围 " + entry.path,
      );
    }
    const actual = external.get(entry.path) ?? measure(entry.path);
    check(
      !seen.has(entry.path) && actual.sha256 === entry.sha256 && actual.bytes === entry.bytes,
      "阶段证据重复或散列不符 " + entry.path,
    );
    seen.add(entry.path);
  }
  if (linked.length)
    check(seen.has(prefix + "LINKS.json") && linked.every((e) => seen.has(e.path)), "阶段未绑定完整关联清单");
  check(seen.has(prefix + "START.json") && seen.has(prefix + "files.json"), "阶段未绑定 START 或源码");
  if (end.status === "PASS") {
    if (id === "L00")
      check(
        seen.has("L00/baseline.json") && seen.has("coverage/original.json") && end.commands?.length >= 20,
        "缺少 L00 基线、原测试清单或命令",
      );
    check(
      end.commands?.length && end.commands.every((c) => c.exitCode === 0) && digest(end.outputHash),
      "阶段通过缺少成功命令或输出摘要",
    );
    if (manifest.candidateId || (id === "L10" && candidateSource))
      check(end.outputHash === (candidateSource ?? manifest.sourceHash), "阶段输出偏离候选");
    for (const [index, command] of end.commands.entries()) {
      const log = command.log ?? `${prefix}commands/${String(index + 1).padStart(2, "0")}/output.log`;
      const meta = log.replace(/output\.log$/, "command.json");
      check(
        log.startsWith(prefix + "commands/") &&
          seen.has(meta) &&
          equal(read(safe(directory, meta)), command) &&
          seen.has(log) &&
          hash(safe(directory, log)) === command.logSha256?.toLowerCase(),
        "阶段命令日志缺失或不符",
      );
    }
  }
  return { ...detail, status: end.status, endedUtc: end.endedUtc, reason: end.reason, next: end.next };
}

export function inspectStage(run, id, issue) {
  const list = attempts(run.directory, id);
  const history = [];
  let state = "PENDING";
  let linked = [];
  for (const attempt of list) {
    let detail;
    try {
      detail = stageAttempt(run, id, attempt, attempt === list.at(-1));
    } catch (error) {
      detail = { attempt, status: "INVALID_EVIDENCE", reason: error.message };
    }
    const { linked: files, ...row } = detail;
    linked = files ?? [];
    history.push(row);
    const { status } = row;
    // 当前可续写状态不能覆盖早先的失败或无效证据。
    if (status === "INVALID_EVIDENCE" || !["FAIL", "INVALID_EVIDENCE"].includes(state)) state = status;
    if (["FAIL", "INVALID_EVIDENCE"].includes(status))
      issue(status, `${id}/${attempt} 历史${status} ${row.reason ?? ""}`.trim());
  }
  return { state, history, current: history.at(-1) ?? { attempt: null, status: "PENDING" }, linked };
}

export function stageHistory(run, stages, issue, details = {}) {
  const states = {};
  for (const { id } of stages) {
    const { state, history, current } = inspectStage(run, id, issue);
    states[id] = state;
    details[id] = { runId: run.manifest.runId, current, history };
  }
  return states;
}

// 复查每次调度及绑定的报告，不能用最后一次摘要覆盖旧失败。
export function dispatchHistory({ directory, manifest }, issue) {
  for (const machine of names(directory, "review/dispatch")) {
    check(machine === manifest.machine.machine, "调度机器不符");
    const identity = {
      runId: manifest.runId,
      candidateId: manifest.candidateId,
      machine,
      manifestHash: sha(JSON.stringify(manifest)),
    };
    const folder = `review/dispatch/${machine}`;
    for (const attempt of attempts(directory, folder)) {
      const path = `${folder}/${attempt}`;
      const logs = [];
      let summary = false;
      for (const name of names(directory, path)) {
        const file = safe(directory, `${path}/${name}`);
        check(name.endsWith(`-${hash(file)}.json`), `调度记录散列不符 ${path}/${name}`);
        const row = read(file);
        if (name.startsWith("summary-")) {
          check(
            !summary && equal(row.logs, logs) && Object.keys(identity).every((k) => row[k] === identity[k]),
            "调度摘要或日志不符",
          );
          summary = true;
        } else {
          check(!summary && equal(row.identity, identity), "调度记录身份不符");
          logs.push(name);
        }
        check(row.attempt === attempt, "调度轮次不符");
        if (["FAIL", "INVALID_EVIDENCE"].includes(row.status))
          issue(row.status, `${path} ${row.id ?? name} ${row.reason ?? row.status}`);
        if (row.reportHash)
          check(hash(safe(directory, `derived/${row.id}.json`)) === row.reportHash, "调度报告已变更 " + row.id);
      }
      if (!summary) issue("BLOCKED", `${path} 调度中断`);
    }
  }
}
