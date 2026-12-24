import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { findLatestRun } from "./candidate.mjs";
import { dispatch, machineBlock, plan, verifyCandidate } from "./dispatch.mjs";
import { doctor, hash, print, root, runs, safe, sha, sourceFiles } from "./io.mjs";

function execute([node, ...args]) {
  return spawnSync(node, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function main({ machine, resume, run: requested }) {
  if (process.version !== "v22.19.0") throw Error("需要 Node 22.19.0");
  if (!["H1", "H2"].includes(machine)) throw Error("必须指定 --machine H1 或 H2");
  const latest = safe(runs, "latest.json");
  if (!fs.existsSync(latest)) throw Error("先运行 live:plan");
  const pointerHash = hash(latest);
  const run = findLatestRun();
  const manifestFile = path.join(run.directory, "manifest.json");
  const manifestHash = hash(manifestFile);
  if (requested !== undefined && requested !== run.runId) throw Error("--run 与当前索引不符，停止调度");
  const cells = plan(run, machine);
  const { manifest } = run;
  print({
    runId: run.runId,
    candidateId: manifest.candidateId,
    machine,
    total: manifest.counts.cells,
    planned: cells.length,
  });
  let block, developmentKey;
  if (manifest.candidateId === null && manifest.status === "DEVELOPMENT") {
    block = "开发态，完成 L00–L10 并运行 live:package --release 后再测正式格";
    developmentKey = sha(JSON.stringify(sourceFiles()));
  } else {
    verifyCandidate(run);
    try {
      block = machineBlock(manifest.machine, doctor(machine), machine);
    } catch (error) {
      block = `无法核验本机，运行 live:doctor。${error.message}`;
    }
    if (!block && !fs.existsSync(safe(root, "scripts/live/measure.mjs"))) block = "缺少 scripts/live/measure.mjs";
  }
  const result = dispatch({
    run,
    cells,
    machine,
    resume,
    block,
    developmentKey,
    notify: print,
    execute(command) {
      if (hash(latest) !== pointerHash || hash(manifestFile) !== manifestHash)
        throw Error("运行索引或清单变化，已停止启动子进程");
      return execute(command);
    },
  });
  print(result);
  process.exitCode = result.exitCode;
}

// 系统在进程退出时释放监听，跨运行目录也只能有一个本机调度器。
const lock = net.createServer((socket) => socket.destroy());
try {
  const { values } = parseArgs({
    options: { machine: { type: "string" }, resume: { type: "boolean" }, run: { type: "string" } },
  });
  lock.listen({ host: "127.0.0.1", port: 49371, exclusive: true });
  await once(lock, "listening");
  main(values);
} catch (error) {
  const busy = error.code === "EADDRINUSE";
  const blocked = busy || error.code === "ENOENT" || /^(需要|必须|先运行|--run|源码与冻结)/.test(error.message);
  print({
    status: blocked ? "BLOCKED" : "INVALID_EVIDENCE",
    reason: busy ? "本机调度锁端口 49371 已占用，稍后 --resume" : error.message,
  });
  process.exitCode = blocked ? 2 : 3;
} finally {
  if (lock.listening) lock.close();
}
