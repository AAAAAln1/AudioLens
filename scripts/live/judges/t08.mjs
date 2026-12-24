import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { alerts } from "./t08-alerts.mjs";
import { auditions } from "./t08-auditions.mjs";
import { assistant, automation } from "./t08-assistant.mjs";
import { list, metrics, need, record, unique } from "./t08-contract.mjs";

/**
 * T08 v1 整套同面采集。raw/T08.json 的公共身份由 evaluateRaw 校验，业务字段为
 * test=T08, version=1, face=W/N/D, sampleRateHz, mode=fixture/physical,
 * alerts[280], auditions[60], assistant[], automation[2]。各行 id 全局唯一，详细字段见各模块
 * 的 record 和 tests/live/judges/t08.test.mjs。帧号为十进制字符串，区间左闭右开。
 * W 只证明离线路径，N/D 必须另含真实模型。OUT05 逐跳只读诊断需另行判定。
 *
 * 正式调用 recomputeT08(raw, cell, witnesses)。witnesses 是调用方从独立核验的
 * 授权真人测点、物理录回、宿主完整审计和网关收据构造的 Map，绝不能从待判 JSON
 * 或 derived 自签。键为行 id，值含 source、cellId、runId、sha256（原始行按
 * JSON.stringify 的 UTF8 字节），助手另附冻结的 text/intent/expected、模型另附
 * 独立网关 call。缺失外证返回 null（verify-cells 的 BLOCKED），冲突抛 EvidenceError。
 * fixture 结果始终带 mode，只供反向自测。sampleCount 为四组独立用例总行数。
 */
const identity = "runId candidateId matrixHash specHash budgetHash fingerprint cellId round";
const groups = ["alerts", "auditions", "assistant", "automation"];
const fields = `test version face sampleRateHz mode ${groups.join(" ")}`;

function corroborate(raw, cell, witnesses) {
  if (!cell || !(witnesses instanceof Map)) return false;
  need(
    raw.cellId === cell.cellId && raw.round === cell.round && raw.face === cell.face && cell.tests.includes("T08"),
    "cell",
  );
  need(!Number.isInteger(cell.rate) || raw.sampleRateHz === cell.rate, "sampleRateHz");
  for (const key of identity.split(" "))
    if (key !== "round") need(typeof raw[key] === "string" && raw[key].trim(), key);
  for (const group of groups) {
    for (const row of raw[group]) {
      const proof = witnesses.get(row.id);
      if (!proof) return false;
      const source = group === "alerts" ? "physical" : "human";
      need(
        proof.source === source && proof.cellId === raw.cellId && proof.runId === raw.runId,
        row.id,
        "来源或采集身份不符",
      );
      need(proof.sha256 === createHash("sha256").update(JSON.stringify(row)).digest("hex"), row.id, "独立观测散列不符");
      if (group === "assistant") {
        need(
          proof.text === row.text && proof.intent === row.intent && equal(proof.expected, row.expected),
          row.id,
          "冻结语料不符",
        );
        if (row.route === "model") need(equal(proof.call, row.call), row.id, "真实网关收据不符");
      }
    }
  }
  return true;
}

export function recomputeT08(raw, cell, witnesses) {
  const fixture = raw?.mode === "fixture";
  record(raw, fixture ? fields : `${fields} ${identity}`, "raw");
  need(raw.test === "T08" && raw.version === 1 && (fixture || raw.mode === "physical"), "version/mode");
  need(["W", "N", "D"].includes(raw.face) && [44100, 48000, 96000].includes(raw.sampleRateHz), "face/sampleRateHz");
  if (cell && !/^F(19|2[0-4])$/.test(cell.group)) return null;
  const ids = new Set();
  for (const key of groups) {
    for (const row of list(raw[key], key)) unique(ids, row?.id, `${key}.id`);
  }
  const { checks, check } = metrics();
  const counts = alerts(raw.alerts, raw.sampleRateHz, check);
  auditions(raw.auditions, check);
  assistant(raw.assistant, raw.sampleRateHz, raw.face, check);
  automation(raw.automation, raw.sampleRateHz, check);
  if (!fixture && !corroborate(raw, cell, witnesses)) return null;
  return { mode: raw.mode, face: raw.face, sampleCount: ids.size, counts, checks, pass: checks.every((x) => x.pass) };
}
