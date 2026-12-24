import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { clients } from "../matrix.mjs";
import { array, need, record, text, trace, uint } from "./t09-contract.mjs";
import { branches, route } from "./t09-route.mjs";

const storage = ["pause500", "pause5000", "quota", "corruptIndex", "recordConfig"];
const suites = {
  F06: ["denied", "busy"],
  F07: ["usb", "bluetooth", "defaultChanged", "wakeDevice"],
  F09: ["trackEnded", "contextSuspended"],
  F05: ["graphRejected"],
  F26: storage,
  F28: ["serviceRestart", "uiFreeze", "autoCrash"],
  F32: ["manualCrash"],
};

// OUT06 的分支在 cellId 第三段而非 cell.sub。次数已在矩阵中逐轮展开，不能在同格复用整套。
function plan(cell) {
  if (
    !cell?.tests?.includes("T09") ||
    !["N", "D", "W"].includes(cell.face) ||
    !clients[cell.face].includes(cell.client)
  )
    return null;
  const { group, round, face } = cell;
  if (group === "OUT06") {
    const index = branches.findIndex(
      (_, i) =>
        cell.cellId ===
        `OUT06_T06+T09_${String(i + 1).padStart(2, "0")}_H2_${face}_${cell.client}_scenario_scenario_scenario_actual_actual_${round}`,
    );
    if (face === "W" || index < 0 || !uint(round) || round === 0 || round > (index < 5 ? 30 : 10)) return null;
    return [[branches[index], round]];
  }
  if (
    !Object.hasOwn(suites, group) ||
    round !== 1 ||
    !cell.cellId.startsWith(`${group}_${cell.tests.join("+")}_${group}-`) ||
    !cell.cellId.endsWith(
      `_H2_${face}_${cell.client}_scenario_${{ F26: "L06", F28: "L07", F32: "L08" }[group] ?? "L02"}_scenario_actual_actual_1`,
    )
  )
    return null;
  if ((group === "F09" && face !== "W") || (["F07", "F28", "F32"].includes(group) && face === "W")) return null;
  return suites[group].flatMap((fault) =>
    Array.from({ length: ["usb", "bluetooth"].includes(fault) ? 10 : 30 }, (_, i) => [fault, i + 1]),
  );
}

export function supportsT09(cell) {
  return typeof cell?.cellId === "string" && plan(cell) !== null;
}

function disk(row, t) {
  const { fault, disk: d, id } = row;
  const { inject, one, before, check, end } = t;
  record(d, "rate capacity tracks", id);
  need([44100, 48000, 96000].includes(d.rate) && uint(d.capacity) && d.capacity > 0 && array(d.tracks), id);
  const begin = one("recordStart"),
    stop = one("recordStop");
  before(begin, inject, stop, end);
  need(begin.frame < inject.frame && inject.frame < stop.frame, id);
  const names = new Set();
  let expected = [];
  if (fault.startsWith("pause")) {
    const resume = one("writerResume", null);
    before(inject, resume, stop);
    const ms = fault === "pause500" ? 500 : 5000;
    need(resume.at - inject.at === ms && resume.frame - inject.frame === (d.rate * ms) / 1000, id);
    // 仅接受注入时队列已空且整帧 FIFO 满后丢新帧的试验，不能按日志自报缺口推断丢失量。
    const queue = one("queueCursors", { read: inject.frame, write: inject.frame });
    before(begin, queue, inject);
    need(queue.frame === inject.frame, id);
    if (ms === 5000 && resume.frame - inject.frame > d.capacity) expected = [[inject.frame + d.capacity, resume.frame]];
  } else if (fault === "quota") {
    const full = one("writeError", "QUOTA_EXCEEDED");
    before(inject, full, one("incomplete", "quota"), stop);
    need(full.frame < stop.frame, id);
    expected = [[full.frame, stop.frame]];
  } else if (fault === "corruptIndex") {
    const damaged = one("indexBytes");
    const recovered = one("reopenedIndex");
    before(inject, damaged, recovered, stop);
    need(text(damaged.value) && damaged.value !== JSON.stringify(d.tracks), id);
    let parsed;
    try {
      parsed = JSON.parse(damaged.value);
    } catch (error) {
      need(error instanceof SyntaxError, id);
    }
    need(parsed === undefined, id);
    check("indexMismatch", Number(!equal(recovered.value, d.tracks)));
  } else {
    const patch = one("patch");
    before(inject, patch, one("automation", { frame: patch.frame, patch: patch.value }), stop);
    record(patch.value, "parameter from to", id);
    need(
      text(patch.value.parameter) &&
        Number.isFinite(patch.value.from) &&
        Number.isFinite(patch.value.to) &&
        patch.value.from !== patch.value.to,
      id,
    );
  }
  for (const [i, track] of d.tracks.entries()) {
    record(track, "id segments gaps", id);
    need(text(track.id) && !names.has(track.id) && array(track.segments) && Array.isArray(track.gaps), id);
    names.add(track.id);
    let next = begin.frame;
    const gaps = [];
    for (const segment of track.segments) {
      record(segment, "start bytes channels epoch rate", id);
      const { start, bytes, channels, epoch, rate } = segment;
      need(
        uint(start) &&
          start >= next &&
          uint(bytes) &&
          bytes > 0 &&
          [1, 2].includes(channels) &&
          bytes % (4 * channels) === 0 &&
          epoch === begin.epoch &&
          rate === d.rate,
        id,
      );
      if (next < start) gaps.push([next, start]);
      next = start + bytes / (4 * channels);
      need(next <= stop.frame, id);
    }
    if (next < stop.frame) gaps.push([next, stop.frame]);
    check(`track${i}.loss`, Number(!equal(gaps, expected)));
    check(`track${i}.unmarked`, Number(!equal(track.gaps, gaps)));
  }
  need(equal(names, new Set(["dry", "processed", "mix"])), id);
}

function crash(row, t) {
  const { inject, one, before, deadline, check, end } = t;
  const auto = row.fault === "autoCrash";
  const original = one("ownership");
  const { role, previous, written, current, userRevision } = original.value ?? {};
  record(original.value, "role previous written current userRevision", row.id);
  need(
    ["media", "communications", "app"].includes(role) &&
      text(previous) &&
      text(written) &&
      written !== previous &&
      current === written &&
      uint(userRevision),
    row.id,
  );
  const exit = one("processExit", "testEngine");
  const read = one("systemRead", { role, current, userRevision });
  before(original, inject, exit, read);
  const write = one(auto ? "watchdogRestore" : "localRestore", { role, target: previous });
  const readback = one("systemReadback");
  before(read, write, readback, one("release", written), end);
  check(
    "unrestored",
    Number(!equal(readback.value, { role, current: previous, userRevision: auto ? userRevision : userRevision + 1 })),
  );
  if (auto) deadline("restoreMs", exit, readback, 5000);
  else {
    const guide = one("guide", {
      role,
      current,
      target: previous,
      steps: ["openSettings", "selectEndpoint", "verify"],
    });
    before(read, guide, write);
    deadline("guideMs", exit, guide, 5000);
  }
  return exit;
}

function scenario(row, t) {
  const { fault, id } = row;
  const { one, before, deadline, inject, end, check } = t;
  if (row.route) return route(row, t);
  let origin = inject;
  if (fault === "uiFreeze") {
    origin = one("uiResume", null);
    before(inject, origin);
    need(origin.at - inject.at === 5000, id);
    const snapshot = one("engineSnapshot");
    const visible = one("uiSnapshot");
    before(origin, snapshot, visible);
    record(snapshot.value, "revision output mute", id);
    need(
      uint(snapshot.value.revision) &&
        snapshot.value.output === end.value.output &&
        snapshot.value.mute === end.value.mute,
      id,
    );
    check("staleSnapshot", Number(!equal(snapshot.value, visible.value)));
    deadline("alignedMs", origin, visible, 1000);
  } else if (fault === "serviceRestart") {
    origin = one("disconnect");
    const restart = one("serviceStarted");
    const connect = one("connected", restart.value);
    need(text(origin.value) && text(restart.value) && origin.value !== restart.value, id);
    before(inject, origin, restart, connect);
    deadline("reconnectMs", origin, connect, 2000);
  } else if (fault.endsWith("Crash")) origin = crash(row, t);
  else if (row.disk) disk(row, t);
  else if (fault === "graphRejected") {
    const graph = one("activeGraph");
    need(text(graph.value), id);
    before(graph, inject, one("switchError", "preflight"), one("graphReadback", graph.value));
  } else if (fault === "trackEnded") {
    const track = one("ended");
    need(text(track.value), id);
    before(inject, track, one("releaseTrack", track.value));
  } else if (fault === "contextSuspended")
    before(inject, one("context", "suspended"), one("gesture", "resume"), one("resumed", "running"));
  else
    before(
      inject,
      one("requestError", fault === "busy" ? "NotReadableError" : "NotAllowedError"),
      one("localPlay", "demo"),
    );
  deadline("promptMs", origin, one("prompt", fault), 1000);
  t.finish();
}

/**
 * T09 v1：witnesses 必须由独立审计方从隔离注入、完整宿主写入/权限审计、UI、时钟、
 * 物理探针与实际文件回读核验后按行签收；禁止据 raw 自制。每次试验独立 receiptId，
 * raw 不能自行豁免通道。缺外证或未实现面返回 null。仅判 T09，不替代 T01/T06。
 */
export function recomputeT09(raw, cell, witnesses) {
  const cases = plan(cell);
  if (!cases) return null;
  const fixture = raw?.mode === "fixture";
  const identity = "runId candidateId matrixHash specHash budgetHash fingerprint";
  const keys = "mode test version cellId face round trials";
  record(raw, fixture ? keys : `${keys} ${identity}`, "raw");
  need(
    (fixture || raw.mode === "physical") &&
      raw.test === "T09" &&
      raw.version === 1 &&
      raw.cellId === cell.cellId &&
      raw.face === cell.face &&
      raw.round === cell.round &&
      array(raw.trials, cases.length),
    "raw",
  );
  if (!fixture) for (const key of identity.split(" ")) need(text(raw[key]), key);
  const checks = [],
    ids = new Set(),
    receipts = new Set();
  let blocked = false;
  for (const [i, [fault, number]] of cases.entries()) {
    const row = raw.trials[i];
    const keys = "id fault number events";
    const isRoute = cell.group === "F07" || cell.group === "OUT06";
    record(row, isRoute ? `${keys} route` : storage.includes(fault) ? `${keys} disk` : keys, `trials.${i}`);
    need(text(row.id) && !ids.has(row.id) && row.fault === fault && row.number === number, `trials.${i}`);
    ids.add(row.id);
    if (!fixture) {
      const proof = witnesses instanceof Map ? witnesses.get(row.id) : null;
      if (!proof) blocked = true;
      else {
        need(
          proof.source === "physical" &&
            proof.cellId === raw.cellId &&
            proof.runId === raw.runId &&
            proof.sha256 === createHash("sha256").update(JSON.stringify(row)).digest("hex"),
          row.id,
        );
        const injection = ["usb", "bluetooth", "hdmi", "format", "mutedSwitch"].includes(fault)
          ? "physical"
          : "automated";
        need(proof.injection === injection && proof.instance === "test" && proof.volume === "test", row.id);
        need(text(proof.receiptId) && !receipts.has(proof.receiptId), row.id);
        receipts.add(proof.receiptId);
      }
    }
    function check(name, actual, threshold = 0) {
      const metric = `${fault}.${number}.${name}`;
      need(Number.isFinite(actual) && actual >= 0 && Number.isFinite(threshold), metric);
      checks.push({ metric, actual, operator: "<=", threshold, pass: actual <= threshold });
    }
    need((!isRoute || row.route) && (!storage.includes(fault) || row.disk), row.id);
    scenario(row, trace(row, check));
  }
  if (blocked) return null;
  return { mode: raw.mode, face: raw.face, sampleCount: cases.length, checks, pass: checks.every((x) => x.pass) };
}
