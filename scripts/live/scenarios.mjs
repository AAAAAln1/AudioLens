import fs from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { hash, read, root, safe, sha } from "./io.mjs";
import { check, digest } from "./verify.mjs";

export const scenarioFile = "scenarios.v1.2.json";
const spec = "docs/live/AudioLens_Live_产品与开发规范_v1.2.md";
const scenarioHash = "1870f994be4fb9fb0e0dc23dec45c7ef7db830e58b4c8f9ae9acf8756e523ad6";
const apps = { qqmusic: "QQ 音乐", browser: "浏览器播放", game: "游戏", meeting: "会议应用" };
const channels = ["listening", "externalRecording", "internalSignal", "operations"];
const recordFields = ["version", "actualApp", "headphones", "actions", "impression"];

function references(value, known) {
  return value.split("、").flatMap((part) => {
    const range = /^(F|OUT|T)(\d{2})(?:–\1(\d{2}))?$/.exec(part);
    check(range, `场景引用格式错误 ${part}`);
    const [, prefix, from, to = from] = range;
    const ids = [];
    for (let n = Number(from); n <= Number(to); n++) ids.push(prefix + String(n).padStart(2, "0"));
    check(ids.length && ids.every((id) => known.has(id)), `场景引用不在 1.1 中 ${part}`);
    return ids;
  });
}

export function scenarios(requirements) {
  const bytes = fs.readFileSync(safe(root, spec));
  check(sha(bytes) === scenarioHash, "1.2 产品规范散列不符");
  const section = bytes.toString("utf8").split("## 七、")[1].split("## 八、")[0];
  const known = new Set([...requirements.features, ...requirements.outputs, ...requirements.tests].map((r) => r.id));
  const cases = [];
  for (const line of section.split(/\r?\n/).filter((s) => /^\| [听说]\d\d /.test(s))) {
    const [, id, steps, expected, links] = line.split("|").map((s) => s.trim());
    const row = { id, steps, expected, references: references(links, known) };
    if (id.startsWith("听")) {
      for (const [key, application] of Object.entries(apps)) {
        cases.push({ ...row, caseId: `${id}-${key}`, application, steps: steps.replace("QQ 音乐", application) });
      }
    } else cases.push({ ...row, caseId: id, application: id === "说01" ? "通话本地自检" : "本地直播预览" });
  }
  check(cases.length === 34 && new Set(cases.map((c) => c.caseId)).size === 34, "1.2 场景展开异常");
  return {
    version: "1.2",
    specHash: scenarioHash,
    baseSpecHash: requirements.specHash,
    channels,
    evidenceIndex: "review/scenarios.v1.2.json",
    indexFields: ["version", "runId", "candidateId", "scenariosHash", "records"],
    recordFields: ["caseId", "status", ...recordFields, "processed", "restored", "reason", "evidence"],
    speechFields: ["authorized", "environment"],
    proofFields: ["path", "sha256"],
    rules: section
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("|"))
      .slice(1),
    cases,
  };
}

export function checkScenarioPlan({ directory, manifest }, expected) {
  const file = safe(directory, scenarioFile);
  if (!("scenariosHash" in manifest) && !fs.existsSync(file)) return false;
  check(
    digest(manifest.scenariosHash) && fs.existsSync(file) && hash(file) === manifest.scenariosHash,
    "1.2 冻结清单缺失或散列不符",
  );
  check(equal(read(file), expected), "1.2 场景、规则或追溯关系不符");
  return true;
}

const text = (s) => typeof s === "string" && s.trim().length > 0;

function checkRecord(record, item, directory, used) {
  const { caseId } = item;
  check(["PASS", "FAIL", "BLOCKED"].includes(record.status), `${caseId} 场景状态无效`);
  if (record.status !== "PASS") {
    check(text(record.reason), `${caseId} 未记录失败或阻塞原因`);
    return;
  }
  check(
    recordFields.every((key) => text(record[key])) &&
      record.restored === true &&
      record.processed === true &&
      !record.reason,
    `${caseId} 缺少现场记录或未处理、未恢复`,
  );
  if (item.id.startsWith("说")) {
    check(
      record.authorized === true && ["local", "isolated"].includes(record.environment),
      `${caseId} 缺少本地自检或隔离授权`,
    );
  }
  // 四类原始证据逐一回读，禁止同一份材料重复充当不同证据。
  for (const channel of channels) {
    const proof = record.evidence?.[channel];
    check(digest(proof?.sha256) && proof.path?.startsWith("raw/"), `${caseId} 缺少 ${channel}`);
    const file = safe(directory, proof.path);
    const stat = fs.statSync(file);
    check(
      stat.isFile() && stat.size > 0 && hash(file) === proof.sha256 && !used.has(proof.sha256),
      `${caseId} ${channel} 为空、散列不符或重复`,
    );
    used.add(proof.sha256);
  }
}

export function inspectScenarios(list, plan, issue) {
  const expected = new Map(plan.cases.map((item) => [item.caseId, item]));
  const seen = new Set();
  const used = new Set();
  for (const { directory, manifest } of list) {
    const file = safe(directory, plan.evidenceIndex);
    if (!fs.existsSync(file)) continue;
    try {
      const index = read(file);
      check(
        digest(manifest.scenariosHash) &&
          digest(manifest.candidateId) &&
          index.version === plan.version &&
          index.runId === manifest.runId &&
          index.candidateId === manifest.candidateId &&
          index.scenariosHash === manifest.scenariosHash &&
          Array.isArray(index.records),
        "1.2 场景证据身份不符",
      );
      for (const record of index.records) {
        const id = record?.caseId;
        check(expected.has(id) && !seen.has(id), `1.2 未知或重复场景 ${id}`);
        checkRecord(record, expected.get(id), directory, used);
        seen.add(id);
        if (record.status !== "PASS") issue(record.status, `${id} ${record.reason}`);
      }
    } catch (error) {
      issue("INVALID_EVIDENCE", `${manifest.runId} ${error.message}`);
    }
  }
  const missing = [...expected.keys()].filter((id) => !seen.has(id));
  if (missing.length) issue("BLOCKED", `1.2 场景未验证 ${missing.length} 格：${missing.join("、")}`);
  // 缺证检查无法替代真实听感和设备输出的独立复核。
  if (seen.size) issue("BLOCKED", "1.2 场景实际声音、操作和恢复结果待独立复核");
  return { planned: expected.size, reported: seen.size, missing };
}
