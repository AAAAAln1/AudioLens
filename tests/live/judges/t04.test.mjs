import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { recomputeT04, supportsT04 } from "../../../scripts/live/judges/t04.mjs";

// 纯内存单测替身：无真人、无录音、无外部授权，绝不能登记为验收证据或签发正式外证。
const cell = {
  cellId: "unit-only-not-release",
  tests: ["T04"],
  group: "F10",
  machine: "H2",
  graph: "scenario",
  face: "W",
  client: "chrome",
  round: 1,
};
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const token = (key) => digest(["synthetic-unit-only", key]);
const header = {
  test: "T04",
  version: 1,
  mode: "human",
  runId: "synthetic-unit-only",
  candidateId: "not-a-release",
  matrixHash: token("matrix"),
  specHash: token("spec"),
  budgetHash: token("budget"),
  fingerprint: token("machine"),
  cellId: cell.cellId,
  round: 1,
  face: "W",
  client: "chrome",
};

function mockReview(raw) {
  const proofs = new Map();
  for (const role of [
    "enrollment",
    "consent",
    "materials",
    "loudness",
    "presentation",
    "ballots",
    "sessions",
    "monitoring",
  ]) {
    proofs.set(`T04:${role}`, {
      role,
      source: ["loudness", "presentation", "monitoring"].includes(role) ? "physical" : "human",
      issuer: token(role),
      runId: header.runId,
      candidateId: header.candidateId,
      cellId: cell.cellId,
      sha256: digest([header, role, raw[role]]),
    });
  }
  return proofs;
}

function synthetic(listeners = 15, users = 6, successes = 5) {
  const raw = {
    ...header,
    enrollment: [],
    consent: [],
    materials: [],
    loudness: [],
    presentation: [],
    ballots: [],
    sessions: [],
    monitoring: [],
  };
  for (const category of ["noisyVoice", "nightDialogue", "ducking", "voiceClarity"]) {
    for (let n = 0; n < 4; n++) {
      const pairId = token(category + n);
      const inputSha256 = token(pairId);
      const baseline = token("dry" + pairId);
      const target = token("wet" + pairId);
      raw.materials.push({ category, pairId, inputSha256, baseline, target, licenseSha256: token("license") });
      for (const audioSha256 of [baseline, target]) {
        raw.loudness.push({
          audioSha256,
          inputSha256,
          startMs: 0,
          durationMs: 10000,
          method: "offline-BS.1770",
          lufs: audioSha256 === baseline ? -22 : -21.5,
        });
      }
    }
  }
  const counts = new Map();
  for (let i = 0; i < Math.max(listeners, users); i++) {
    const id = token(`anon${i}`);
    const listener = i < listeners;
    const firstUser = i < users;
    raw.enrollment.push({ id, personToken: token(`identity${i}`), developer: false, listener, firstUser });
    const scopes = ["study"];
    if (listener) scopes.push("listening");
    if (firstUser) scopes.push("recording");
    raw.consent.push({ id, receiptSha256: token(`receipt${i}`), decision: "granted", scopes, atMs: 1 });
    if (firstUser) {
      const actions = ["soundcheck", "audition", "record", "studio", "export"].map((task, j) => ({
        task,
        atMs: 1000 * (j + 1),
        actor: id,
        outcome: i >= successes && j === 4 ? "failed" : "done",
      }));
      raw.sessions.push({ id, startMs: 100, endMs: 6000, actions });
      raw.monitoring.push({ id, startMs: 100, endMs: 6000, initial: "off", changes: [] });
    }
    if (!listener) continue;
    const seed = token(`seed${i}`);
    const rank = (pair) => digest([seed, "order", pair.pairId]);
    const order = [...raw.materials].sort((a, b) => rank(a).localeCompare(rank(b)));
    const trials = order.map(({ pairId, category, baseline, target }, j) => {
      const trialId = token(`${id}${pairId}`);
      const startMs = 7000 + j * 21000;
      const first = parseInt(digest([seed, "side", pairId]).slice(0, 2), 16) < 128;
      const count = (counts.get(category) ?? 0) + 1;
      counts.set(category, count);
      const choice = count <= Math.ceil(listeners * 4 * 0.7) ? (first ? "A" : "B") : "neutral";
      const severeDefects = count <= Math.floor(listeners * 4 * 0.05) ? ["pop", "cutWord"] : [];
      raw.ballots.push({ id, trialId, choice, severeDefects, atMs: startMs + 20000 });
      return { trialId, pairId, startMs, labels: "A/B", A: first ? target : baseline, B: first ? baseline : target };
    });
    raw.presentation.push({ id, seed, trials });
  }
  return raw;
}

const judge = (raw) => recomputeT04(raw, cell, mockReview(raw));
const invalid = (fn) => assert.throws(fn, { code: "INVALID_EVIDENCE" });
const failed = (raw, metric) => {
  const result = judge(raw);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((item) => item.metric === metric).pass, false);
};

test("T04: only frozen H2 scenario surfaces, including the native-only F23 exception", () => {
  for (const [face, client] of [
    ["W", "chrome"],
    ["W", "msedge"],
    ["N", "local"],
    ["D", "webview2"],
  ]) {
    for (let f = 10; f <= 27; f++) {
      assert.equal(
        supportsT04({ ...cell, group: `F${f}`, face, client }),
        (f <= 15 || f >= 19) && !(face === "W" && f === 23),
      );
    }
  }
  for (const change of [{ face: "C" }, { machine: "H1" }, { round: 2 }, { client: "chromium" }, { tests: [] }])
    assert.equal(recomputeT04(synthetic(), { ...cell, ...change }), null);
});

test("T04: 70% inclusive, 5% inclusive, multiple defects only one vote, neutral included", () => {
  const raw = synthetic();
  const result = judge(raw);
  assert.equal(result.pass, true);
  assert.equal(result.sampleCount, 246);
  for (const votes of Object.values(result.votes))
    assert.deepEqual(votes, { total: 60, target: 42, neutral: 18, severe: 3 });
  assert.equal(result.checks.length, 14);
  for (const { actual, threshold, operator } of result.checks) {
    assert.ok(Number.isFinite(actual) && Number.isFinite(threshold));
    assert.ok([">=", "<="].includes(operator));
  }
  const category = raw.materials.find((pair) => pair.pairId === raw.presentation[0].trials[0].pairId).category;
  raw.ballots[0].choice = "neutral";
  failed(raw, `${category}.targetRate`);
  const bad = synthetic();
  const index = bad.ballots.findIndex((ballot) => ballot.choice === "neutral");
  bad.ballots[index].severeDefects.push("metallic");
  const pairId = bad.presentation[Math.floor(index / 16)].trials[index % 16].pairId;
  failed(bad, `${bad.materials.find((pair) => pair.pairId === pairId).category}.severeRate`);
});

test("T04: participant minima and unsuccessful chains are not discarded", () => {
  assert.equal(judge(synthetic(12)).pass, true);
  failed(synthetic(11), "listeners");
  failed(synthetic(12, 5), "firstUsers");
  failed(synthetic(12, 6, 4), "completed");
  assert.equal(judge(synthetic(0)), null);
  assert.equal(judge(synthetic(12, 0)), null);
  const raw = synthetic();
  raw.sessions[4].actions.pop();
  failed(raw, "completed");
});

test("T04: monitor history covers failures; count affected users, not switches", () => {
  const raw = synthetic();
  raw.monitoring[5].changes.push(
    { atMs: 150, route: "headphones", requested: false },
    { atMs: 200, route: "speaker", requested: true },
  );
  assert.equal(judge(raw).pass, true);
  raw.monitoring[5].changes.push(
    { atMs: 300, route: "speaker", requested: false },
    { atMs: 400, route: "speaker", requested: false },
  );
  failed(raw, "unintendedSpeakerUsers");
  assert.equal(judge(raw).checks.find((x) => x.metric === "unintendedSpeakerUsers").actual, 1);
});

test("T04: 10s and 0.5 LU inclusive, fail just outside", () => {
  const raw = synthetic();
  raw.loudness[0].lufs = -22.001;
  failed(raw, "maxDeltaLU");
  raw.loudness[0].durationMs = raw.loudness[1].durationMs = 9999;
  failed(raw, "minClipMs");
});

test("T04: omitted, substituted, cross-role or stale external evidence cannot pass", () => {
  const raw = synthetic();
  assert.equal(recomputeT04(raw, cell), null);
  assert.equal(recomputeT04(null, cell), null);
  for (const [key, proof] of mockReview(raw)) {
    const proofs = mockReview(raw);
    proofs.delete(key);
    assert.equal(recomputeT04(raw, cell, proofs), null);
    for (const change of [
      { role: "unknown" },
      { source: "fixture" },
      { source: "simulation" },
      { runId: "other" },
      { cellId: "other" },
      { candidateId: "other" },
      { sha256: token("stale") },
      { pass: true },
    ]) {
      proofs.set(key, { ...proof, ...change });
      invalid(() => recomputeT04(raw, cell, proofs));
    }
  }
  const proofs = mockReview(raw);
  proofs.get("T04:consent").issuer = proofs.get("T04:enrollment").issuer;
  invalid(() => recomputeT04(raw, cell, proofs));
  const original = mockReview(raw);
  raw.ballots[0].choice = "neutral";
  invalid(() => recomputeT04(raw, cell, original));
});

test("T04: invalid even with matching mock digests", () => {
  const template = synthetic();
  for (const mutate of [
    (r) => (r.mode = "fixture"),
    (r) => (r.mode = "simulation"),
    (r) => (r.pass = true),
    (r) => (r.cellId = "elsewhere"),
    (r) => (r.round = 2),
    (r) => (r.face = "N"),
    (r) => (r.enrollment[1].id = r.enrollment[0].id),
    (r) => (r.enrollment[1].personToken = r.enrollment[0].personToken),
    (r) => (r.enrollment[0].developer = true),
    (r) => (r.enrollment[0].id = "not-anonymous"),
    (r) => (r.enrollment[0].name = "not-permitted"),
    (r) => (r.consent[0].decision = "withdrawn"),
    (r) => (r.consent[0].atMs = 101),
    (r) => r.consent[0].scopes.pop(),
    (r) => r.consent.pop(),
    (r) => (r.consent[0].receiptSha256 = r.consent[1].receiptSha256),
    (r) => (r.materials[0].category = "ducking"),
    (r) => (r.materials[0].licenseSha256 = ""),
    (r) => (r.materials[0].target = r.materials[0].baseline),
    (r) => (r.materials[0].inputSha256 = r.materials[1].inputSha256),
    (r) => r.loudness.pop(),
    (r) => (r.loudness[0].lufs = -Infinity),
    (r) => (r.loudness[0].lufs = -70),
    (r) => (r.loudness[0].startMs = 1),
    (r) => (r.loudness[0].inputSha256 = token("different")),
    (r) => (r.presentation[0].seed = r.presentation[1].seed),
    (r) => (r.presentation[0].seed = token("new")),
    (r) => r.presentation[0].trials.reverse(),
    (r) => r.presentation[0].trials.pop(),
    (r) => (r.presentation[0].trials[0].A = r.presentation[0].trials[0].B),
    (r) => (r.presentation[0].trials[0].labels = "enhanced"),
    (r) => (r.presentation[0].trials[0].startMs = 7100),
    (r) => r.ballots.pop(),
    (r) => (r.ballots[0].trialId = r.ballots[1].trialId),
    (r) => (r.ballots[0].id = r.enrollment[1].id),
    (r) => (r.ballots[0].choice = "target"),
    (r) => (r.ballots[0].pass = true),
    (r) => (r.ballots[0].severeDefects = ["none"]),
    (r) => r.sessions.pop(),
    (r) => (r.sessions[0].actions[0].actor = r.sessions[1].id),
    (r) => (r.sessions[0].actions[0].task = "export"),
    (r) => (r.sessions[0].actions[0].outcome = "failed"),
    (r) => (r.sessions[0].actions[1].atMs = 1000),
    (r) => r.monitoring.pop(),
    (r) => (r.monitoring[0].initial = "speaker"),
    (r) => (r.monitoring[0].endMs = 5000),
    (r) => r.monitoring[0].changes.push({ atMs: 7000, route: "speaker", requested: true }),
  ]) {
    const raw = structuredClone(template);
    mutate(raw);
    assert.throws(() => judge(raw), { code: "INVALID_EVIDENCE" }, String(mutate));
  }
});
