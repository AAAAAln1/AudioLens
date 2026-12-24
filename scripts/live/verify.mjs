import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hash, read, runs, safe } from "./io.mjs";

export function check(ok, message) {
  if (!ok) throw Error(message);
}

export const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const validId = (value) => typeof value === "string" && /^[\w-]+$/.test(value);

export function selectEvidence(op, args, base = runs) {
  check(
    !Object.keys(args).some((k) => !["latest", "candidate", "evidence", "recompute"].includes(k)),
    "不支持的索引参数",
  );
  if (args.candidate !== undefined || args.evidence !== undefined) {
    check(!args.latest && digest(args.candidate) && args.evidence, "需同时指定候选与证据目录，不能混用 --latest");
    return { index: "explicit", candidateId: args.candidate, directory: path.resolve(args.evidence) };
  }
  check(args.latest, "请指定 --latest 或 --candidate <id> --evidence <dir>");
  let index = "latest-candidate.json";
  // 包括损坏的链接在内，已有候选索引一律不得回退。
  const exists = (name) => fs.lstatSync(safe(base, name), { throwIfNoEntry: false }) !== undefined;
  if (!exists(index)) {
    if (op === "verify" || !exists("latest.json"))
      return {
        index,
        candidateId: null,
        status: "BLOCKED",
        exitCode: 2,
        reason: "无冻结候选，缺少 latest-candidate.json",
      };
    index = "latest.json";
  }
  const { runId, candidateId, manifestHash } = read(safe(base, index));
  const development = index === "latest.json";
  check(
    validId(runId) && digest(manifestHash) && (development ? candidateId === null : digest(candidateId)),
    index + " 索引身份无效",
  );
  const directory = safe(base, runId);
  check(hash(safe(directory, "manifest.json")) === manifestHash, index + " 清单散列不匹配");
  return { index, development, runId, candidateId, manifestHash, directory };
}

export function inspect(op, args) {
  const selection = selectEvidence(op, args);
  if (selection.exitCode) return selection;
  const worker = fileURLToPath(new URL("./verify-worker.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [worker], {
    input: JSON.stringify({ selection, op, recompute: args.recompute === true }),
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (child.error || child.signal || !child.stdout)
    return {
      ...selection,
      status: "BLOCKED",
      exitCode: 2,
      reason: `复算进程未完成 ${child.error?.message || child.signal || child.stderr}`,
    };
  const result = JSON.parse(child.stdout);
  check(
    result.exitCode === child.status && (op === "status" || [1, 2, 3].includes(child.status)),
    "复算进程退出码冲突",
  );
  return { ...selection, ...result };
}
