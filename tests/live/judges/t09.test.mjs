import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { recomputeT09 } from "../../../scripts/live/judges/t09.mjs";
import { EvidenceError } from "../../../scripts/live/judges/errors.mjs";

const types = [
  "deviceFirst",
  "sessionFirst",
  "duplicate",
  "lateOld",
  "openFailed",
  "usb",
  "bluetooth",
  "hdmi",
  "format",
  "mutedSwitch",
];
const groups = {
  F05: ["graphRejected"],
  F06: ["denied", "busy"],
  F07: ["usb", "bluetooth", "defaultChanged", "wakeDevice"],
  F09: ["trackEnded", "contextSuspended"],
  F26: ["pause500", "pause5000", "quota", "corruptIndex", "recordConfig"],
  F28: ["serviceRestart", "uiFreeze", "autoCrash"],
  F32: ["manualCrash"],
};
const base = { mic: false, config: "user", output: "a", mute: false };
function row(fault, number) {
  const events = [];
  const r = { id: `${fault}-${number}`, fault, number, events };
  function push(at, name, value = null) {
    events.push([events.length + 1, at, 1, at * 48, name, value]);
  }
  push(0, "baseline", base);
  if (fault === "graphRejected") push(1, "activeGraph", "g");
  if (fault.endsWith("Crash"))
    push(1, "ownership", { role: "media", previous: "a", written: "v", current: "v", userRevision: 2 });
  if (groups.F26.includes(fault)) push(1, "recordStart");
  if (fault.startsWith("pause")) push(10, "queueCursors", { read: 480, write: 480 });
  push(10, "inject", fault);
  if (fault === "serviceRestart") push(11, "disconnect", "old");
  if (fault === "uiFreeze") push(5010, "uiResume");
  if (!fault.endsWith("Crash")) push(fault === "uiFreeze" ? 5010 : 12, "prompt", fault);
  if (fault === "graphRejected") {
    push(13, "switchError", "preflight");
    push(14, "graphReadback", "g");
  }
  if (groups.F06.includes(fault)) {
    push(13, "requestError", fault === "busy" ? "NotReadableError" : "NotAllowedError");
    push(14, "localPlay", "demo");
  }
  if (fault === "serviceRestart") {
    push(13, "serviceStarted", "new");
    push(2011, "connected", "new");
  }
  if (fault === "uiFreeze") {
    const snapshot = { revision: 2, output: "a", mute: false };
    push(5100, "engineSnapshot", snapshot);
    push(6010, "uiSnapshot", snapshot);
  }
  if (fault === "trackEnded") {
    push(13, "ended", "track");
    push(14, "releaseTrack", "track");
  }
  if (fault === "contextSuspended") {
    push(13, "context", "suspended");
    push(14, "gesture", "resume");
    push(15, "resumed", "running");
  }
  if (fault.endsWith("Crash")) {
    const auto = fault === "autoCrash";
    push(13, "processExit", "testEngine");
    push(14, "prompt", fault);
    push(14, "systemRead", { role: "media", current: "v", userRevision: 2 });
    if (!auto)
      push(5013, "guide", {
        role: "media",
        current: "v",
        target: "a",
        steps: ["openSettings", "selectEndpoint", "verify"],
      });
    push(auto ? 20 : 5100, auto ? "watchdogRestore" : "localRestore", { role: "media", target: "a" });
    push(auto ? 5013 : 5200, "systemReadback", { role: "media", current: "a", userRevision: auto ? 2 : 3 });
    push(5300, "release", "v");
  }
  if (groups.F26.includes(fault)) {
    const capacity = 48000;
    const gaps = fault === "pause5000" ? [[48480, 240480]] : fault === "quota" ? [[960, 288000]] : [];
    const segments = [];
    const add = (start, end) => segments.push({ start, bytes: (end - start) * 4, channels: 1, epoch: 1, rate: 48000 });
    add(48, gaps[0]?.[0] ?? 288000);
    if (fault === "pause5000") add(240480, 288000);
    const tracks = ["dry", "processed", "mix"].map((id) => ({
      id,
      segments: structuredClone(segments),
      gaps: structuredClone(gaps),
    }));
    r.disk = { rate: 48000, capacity, tracks };
    if (fault.startsWith("pause")) push(fault === "pause500" ? 510 : 5010, "writerResume");
    if (fault === "quota") {
      push(20, "writeError", "QUOTA_EXCEEDED");
      push(21, "incomplete", "quota");
    }
    if (fault === "corruptIndex") {
      push(20, "indexBytes", "{");
      push(21, "reopenedIndex", structuredClone(tracks));
    }
    if (fault === "recordConfig") {
      const patch = { parameter: "gain", from: 1, to: 2 };
      push(20, "patch", patch);
      push(21, "automation", { frame: 960, patch });
    }
    push(6000, "recordStop");
  }
  push(7000, "finish", base);
  return r;
}

function routing(fault, number) {
  const events = [];
  const mute = fault === "mutedSwitch";
  const target = ["usb", "bluetooth", "hdmi", "format"].includes(fault) ? "a" : "b";
  function push(at, name, value) {
    events.push([events.length + 1, at, at < 100 ? 1 : 2, at * 48, name, value]);
  }
  push(0, "baseline", { ...base, mute });
  push(5, "inject", fault);
  if (["hdmi", "wakeDevice"].includes(fault)) push(6, "sleep", "a");
  if (["usb", "bluetooth"].includes(fault)) push(6, "removed", "a");
  if (fault === "defaultChanged") push(6, "default", { from: "a", to: "b" });
  push(10, "ioFailure", "a");
  push(11, "firstFault", { at: 10, frame: 480 });
  const notice = { generation: 4, id: "a", thread: "notify", action: "enqueue" };
  push(15, fault === "sessionFirst" ? "session" : "device", notice);
  push(16, fault === "sessionFirst" ? "device" : "session", notice);
  if (fault === "duplicate") push(17, "device", notice);
  if (fault === "openFailed") push(18, "openError", { id: target, generation: 4 });
  if (["hdmi", "wakeDevice"].includes(fault)) push(19, "wake", "a");
  push(20, "prompt", fault);
  const initial = { rate: 48000, channels: 1 },
    format = { rate: 48000, channels: fault === "format" ? 2 : 1 };
  const state = { generation: 4, id: target, role: "media", format, oldPosition: 4800, mute };
  push(65, "available", state);
  push(70, "localConfirm", target);
  push(80, "enumerate", { ...state, thread: "control" });
  push(90, "negotiated", state);
  push(100, "epochMap", { from: 1, to: 2, graph: 4800, oldPosition: 4800, newPosition: 0 });
  push(100, "commit", { id: target, generation: 4, format, mute, position: 0 });
  if (fault === "lateOld") push(105, "device", { ...notice, generation: 3 });
  push(120, "finish", { ...base, output: target, mute });
  const devices = ["a", "b", "s"].map((id, i) => ({
    id,
    name: "same",
    transport: i === 2 ? "internal" : ["usb", "bluetooth", "hdmi"].includes(fault) ? fault : "usb",
  }));
  const blocks = Array.from({ length: 12 }, (_, i) => {
    const output = i < 10 ? "a" : target;
    const amplitude = !mute && (i < 2 || i >= 10) ? 0.5 : 0;
    return {
      at: i * 10,
      graph: i * 480,
      hardware: (i % 10) * 480,
      epoch: i < 10 ? 1 : 2,
      output,
      pcm: [[480 * (i < 10 ? 1 : format.channels), amplitude]],
      taps: devices.map((d) => [[480, d.id === output ? amplitude : 0]]),
    };
  });
  const anchors = [
    { epoch: 1, startMs: 0, endMs: 100, startPosition: 0, endPosition: 4800 },
    { epoch: 2, startMs: 100, endMs: 120, startPosition: 0, endPosition: 960 },
  ];
  return {
    fault,
    id: `${fault}-${number}`,
    number,
    events,
    route: { period: 480, devices, blocks, initial, target, anchors },
  };
}

function fixture(group, face = "N", round = 1) {
  const client = { N: "local", D: "webview2", W: "chrome" }[face];
  const out = typeof group === "number";
  const sub = out ? String(group).padStart(2, "0") : `${group}-01`;
  const trials = out
    ? [routing(types[group - 1], round)]
    : groups[group].flatMap((fault) =>
        Array.from({ length: ["usb", "bluetooth"].includes(fault) ? 10 : 30 }, (_, i) =>
          (group === "F07" ? routing : row)(fault, i + 1),
        ),
      );
  if (out) group = "OUT06";
  const tests = out
    ? ["T06", "T09"]
    : (
        {
          F26: "T01 T04 T06 T07 T09 T10 T12 T13 T14",
          F28: "T01 T07 T09 T10 T11 T12 T13 T14",
          F32: "T01 T02 T05 T07 T09 T10 T12 T13 T14",
        }[group] ?? "T01 T02 T07 T09 T10 T13 T14"
      ).split(" ");
  const cellId = `${group}_${tests.join("+")}_${sub}_H2_${face}_${client}_scenario_${out ? "scenario" : ({ F26: "L06", F28: "L07", F32: "L08" }[group] ?? "L02")}_scenario_actual_actual_${round}`;
  const cell = { cellId, group, face, client, round, tests };
  return [{ mode: "fixture", test: "T09", version: 1, cellId, face, round, trials }, cell];
}
function event(r, kind) {
  return r.events.find((e) => e[4] === kind);
}
function invalid(input) {
  assert.throws(() => recomputeT09(...input), EvidenceError);
}
function failed(input, metric) {
  const result = recomputeT09(...input);
  assert.equal(result.pass, false);
  assert.ok(result.checks.some((x) => !x.pass && x.metric.endsWith(metric)));
}

test("scoped feature suites: independent sample counts and surface gates", () => {
  for (const [group, n] of Object.entries({ F05: 30, F06: 60, F07: 80, F09: 60, F26: 150, F28: 90, F32: 30 })) {
    const result = recomputeT09(...fixture(group, group === "F09" ? "W" : "N"));
    assert.equal(result.pass, true);
    assert.equal(result.sampleCount, n);
  }
  assert.equal(recomputeT09(...fixture("F28", "W")), null);
  assert.equal(recomputeT09(...fixture("F09", "D")), null);
  assert.equal(recomputeT09(...fixture(2, "W")), null);
});
test("OUT06 one witnessed trial per matrix round, both native clients", () => {
  for (const face of ["N", "D"])
    for (let i = 1; i <= 10; i++) {
      const n = i <= 5 ? 30 : 10;
      const result = recomputeT09(...fixture(i, face, n));
      assert.equal(result.pass, true);
      assert.equal(result.sampleCount, 1);
      assert.equal(recomputeT09(...fixture(i, face, n + 1)), null);
    }
});
test("reject missing, duplicated, late, cross-generation, invented or summarized evidence", () => {
  for (const mutate of [
    (r) => r.events.pop(),
    (r) => r.events.push(r.events.at(-1)),
    (r) => (event(r, "localConfirm")[1] = 110),
    (r) => (event(r, "epochMap")[5].to = 1),
    (r) => r.route.blocks[2].hardware++,
    (r) => r.route.blocks.splice(1, 1),
    (r) => (r.pass = true),
    (r) => (event(r, "firstFault")[5].at = 15),
    (r) => (event(r, "device")[5].thread = "control"),
    (r) => (event(r, "device")[5].generation = 3),
    (r) => (event(r, "session")[4] = "device"),
  ]) {
    const input = fixture(1);
    mutate(input[0].trials[0]);
    invalid(input);
  }
  const input = fixture("F06");
  input[0].trials.pop();
  invalid(input);
});
test("mute starts on second callback at latest, no rebound, no single-sample leakage", () => {
  for (const [branch, metric, mutate] of [
    [1, "firstMutedPeriod", (r) => (r.route.blocks[2].pcm = [[480, 1]])],
    [1, "protectionInterrupted", (r) => (r.route.blocks[5].pcm = [[480, 1]])],
    [
      8,
      "wrongOrMutedSound",
      (r) =>
        (r.route.blocks[4].taps[2] = [
          [479, 0],
          [1, 0.01],
        ]),
    ],
    [10, "wrongOrMutedSound", (r) => (r.route.blocks[11].pcm = [[480, 1]])],
    [4, "invalidCommit", (r) => event(r, "commit")[5].generation--],
  ]) {
    const input = fixture(branch);
    mutate(input[0].trials[0]);
    failed(input, metric);
  }
});
test("independent clock mapping, notification first and 3 s restoration boundary", () => {
  const input = fixture(1);
  const r = input[0].trials[0];
  const io = event(r, "ioFailure"),
    device = event(r, "device");
  [io[4], io[5], device[4], device[5]] = [device[4], device[5], io[4], io[5]];
  assert.equal(recomputeT09(...input).pass, true);
  r.route.blocks[3].at += 1;
  invalid(input);
  r.route.blocks[3].at -= 1;
  const silent = structuredClone(r.route.blocks[5]);
  const sound = r.route.blocks.pop();
  r.route.blocks.pop();
  for (let i = 0; i <= 298; i++)
    r.route.blocks.push({
      ...(i === 298 ? sound : silent),
      at: 100 + 10 * i,
      epoch: 2,
      output: "b",
      hardware: i * 480,
      graph: 4800 + i * 480,
    });
  r.route.anchors[1].endMs = 3090;
  r.route.anchors[1].endPosition = 299 * 480;
  event(r, "finish")[1] = 3090;
  event(r, "finish")[3] = 3090 * 48;
  failed(input, "recoveryMs");
});

test("deadlines and UI snapshot readback are independent", () => {
  for (const [fault, kind, metric] of [
    ["uiFreeze", "uiSnapshot", "alignedMs"],
    ["serviceRestart", "connected", "reconnectMs"],
    ["autoCrash", "systemReadback", "restoreMs"],
    ["manualCrash", "guide", "guideMs"],
  ]) {
    const input = fixture(fault === "manualCrash" ? "F32" : "F28", "D");
    event(
      input[0].trials.find((r) => r.fault === fault),
      kind,
    )[1]++;
    failed(input, metric);
  }
  const input = fixture("F28");
  event(input[0].trials[30], "uiSnapshot")[5] = { revision: 1 };
  failed(input, "staleSnapshot");
});
test("byte-derived short loss, long interruption and quota, corrupt index, patch frame", () => {
  for (const [i, metric, mutate] of [
    [0, "loss", (r) => (r.disk.tracks[1].segments[0].bytes -= 4)],
    [30, "unmarked", (r) => r.disk.tracks[2].gaps[0][0]++],
    [60, "unmarked", (r) => (r.disk.tracks[0].gaps = [])],
    [90, "indexMismatch", (r) => event(r, "reopenedIndex")[5].pop()],
  ]) {
    const input = fixture("F26", "W");
    mutate(input[0].trials[i]);
    failed(input, metric);
  }
  const input = fixture("F26");
  event(input[0].trials[120], "automation")[5].frame++;
  invalid(input);
});
test("transient side effects survive identical final state; no missing or reused receipt", () => {
  const input = fixture("F06");
  const [raw, cell] = input;
  const trial = raw.trials[0];
  trial.events.splice(-1, 0, [6, 15, 1, 720, "micOpen", "unexpected"]);
  trial.events.at(-1)[0]++;
  failed(input, "unsafeActions");
  Object.assign(raw, {
    mode: "physical",
    runId: "synthetic",
    candidateId: "fake",
    matrixHash: "m",
    specHash: "s",
    budgetHash: "b",
    fingerprint: "host",
  });
  assert.equal(recomputeT09(...input), null);
  const proofs = new Map(
    raw.trials.map((r) => [
      r.id,
      {
        source: "physical",
        runId: raw.runId,
        cellId: cell.cellId,
        receiptId: r.id,
        injection: "automated",
        instance: "test",
        volume: "test",
        sha256: createHash("sha256").update(JSON.stringify(r)).digest("hex"),
      },
    ]),
  );
  assert.equal(recomputeT09(...input, proofs).pass, false);
  proofs.get(trial.id).receiptId = raw.trials[1].id;
  invalid([...input, proofs]);
  proofs.get(trial.id).sha256 = "mismatch";
  invalid([...input, proofs]);
});
