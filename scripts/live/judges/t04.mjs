import { createHash } from "node:crypto";
import { EvidenceError, requireObject } from "./errors.mjs";

const categories = ["noisyVoice", "nightDialogue", "ducking", "voiceClarity"];
const tasks = ["soundcheck", "audition", "record", "studio", "export"];
const roles = {
  enrollment: "human",
  consent: "human",
  materials: "human",
  loudness: "physical",
  presentation: "physical",
  ballots: "human",
  sessions: "human",
  monitoring: "physical",
};
const identity = "runId candidateId matrixHash specHash budgetHash fingerprint cellId round face client";
const headers = `test version mode ${identity}`.split(" ");
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function supportsT04(cell) {
  return Boolean(
    cell?.tests?.includes("T04") &&
      /^F(1[0-59]|2[0-7])$/.test(cell.group) &&
      cell.machine === "H2" &&
      cell.graph === "scenario" &&
      cell.round === 1 &&
      ((cell.face === "W" && cell.group !== "F23" && ["chrome", "msedge"].includes(cell.client)) ||
        (cell.face === "N" && cell.client === "local") ||
        (cell.face === "D" && cell.client === "webview2")),
  );
}

function need(condition, path) {
  if (!condition) throw new EvidenceError("INVALID_EVIDENCE", "无效、冲突或重复的原始观测", `T04.${path}`);
}

// 只接受匿名原始字段，未知字段（包括姓名、结论、模拟来源）均拒绝，错误中不回显观测值。
function record(value, fields, path) {
  requireObject(value, `T04.${path}`);
  const keys = fields.split(" ");
  need(Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)), path);
}

function opaque(value, path) {
  need(typeof value === "string" && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value), path);
}

function distinct(set, value, path) {
  opaque(value, path);
  need(!set.has(value), path);
  set.add(value);
}

function time(value, after, path) {
  need(Number.isSafeInteger(value) && value > after, path);
  return value;
}

/**
 * 调用方必须从独立核验的外部档案建立 Map，不能从待判 JSON、derived 或自报散列建立。
 * 每个 T04:<role> 对应不同采集方的完整有序记录，sha256 为 JSON.stringify([header, role, rows])
 * 的 UTF8 散列，header 按 headers 顺序构造。issuer 是外部核验方的匿名标识，不是参与者姓名。
 * 约束完整分母、角色及当格身份；本模块不负责签发或认证外证。
 */
function corroborate(raw, witnesses) {
  if (!(witnesses instanceof Map)) return false;
  const header = Object.fromEntries(headers.map((key) => [key, raw[key]]));
  const issuers = new Set();
  let complete = true;
  for (const [role, source] of Object.entries(roles)) {
    const key = `T04:${role}`;
    if (!witnesses.has(key)) {
      complete = false;
      continue;
    }
    const proof = witnesses.get(key);
    record(proof, "role source issuer runId candidateId cellId sha256", key);
    distinct(issuers, proof.issuer, key);
    need(
      proof.role === role &&
        proof.source === source &&
        proof.cellId === raw.cellId &&
        proof.runId === raw.runId &&
        proof.candidateId === raw.candidateId &&
        proof.sha256 === hash([header, role, raw[role]]),
      key,
    );
  }
  return complete;
}

function participants(raw) {
  const people = new Map();
  const tokens = new Set();
  const receipts = new Set();
  for (const row of raw.enrollment) {
    record(row, "id personToken developer listener firstUser", "enrollment");
    opaque(row.id, "id");
    distinct(tokens, row.personToken, "personToken");
    need(
      !people.has(row.id) &&
        row.developer === false &&
        typeof row.listener === "boolean" &&
        typeof row.firstUser === "boolean" &&
        (row.listener || row.firstUser),
      "eligibility",
    );
    people.set(row.id, { ...row });
  }
  need(raw.consent.length === people.size, "consent");
  for (const row of raw.consent) {
    record(row, "id receiptSha256 decision scopes atMs", "consent");
    const person = people.get(row.id);
    distinct(receipts, row.receiptSha256, "receiptSha256");
    need(person && person.consentMs === undefined && row.decision === "granted", "consent");
    const scopes = ["study"];
    if (person.listener) scopes.push("listening");
    if (person.firstUser) scopes.push("recording");
    need(
      Array.isArray(row.scopes) &&
        row.scopes.length === scopes.length &&
        scopes.every((scope) => row.scopes.includes(scope)),
      "scopes",
    );
    person.consentMs = time(row.atMs, -1, "consent.atMs");
  }
  return people;
}

function materials(raw, check) {
  const pairs = new Map();
  const audio = new Set();
  const clips = new Set();
  const counts = new Map(categories.map((category) => [category, 0]));
  for (const row of raw.materials) {
    record(row, "pairId category inputSha256 licenseSha256 baseline target", "materials");
    opaque(row.pairId, "pairId");
    opaque(row.licenseSha256, "licenseSha256");
    distinct(clips, row.inputSha256, "inputSha256");
    distinct(audio, row.baseline, "baseline");
    distinct(audio, row.target, "target");
    need(!pairs.has(row.pairId) && counts.has(row.category), "pair");
    counts.set(row.category, counts.get(row.category) + 1);
    pairs.set(row.pairId, row);
  }
  for (const count of counts.values()) need(count === 4, "category.pairs");
  // 两个渲染分别由独立测量方在相同离线对齐语音区间测量，禁用静音估计。
  const levels = new Map();
  for (const row of raw.loudness) {
    record(row, "audioSha256 inputSha256 startMs durationMs method lufs", "loudness");
    need(
      audio.has(row.audioSha256) &&
        !levels.has(row.audioSha256) &&
        row.method === "offline-BS.1770" &&
        Number.isFinite(row.lufs) &&
        row.lufs > -70,
      "loudness",
    );
    time(row.startMs, -1, "startMs");
    time(row.durationMs, 0, "durationMs");
    levels.set(row.audioSha256, row);
  }
  let difference = 0;
  let shortest = Infinity;
  for (const pair of pairs.values()) {
    const a = levels.get(pair.baseline);
    const b = levels.get(pair.target);
    need(
      a &&
        b &&
        a.inputSha256 === pair.inputSha256 &&
        b.inputSha256 === pair.inputSha256 &&
        a.startMs === b.startMs &&
        a.durationMs === b.durationMs,
      "alignment",
    );
    difference = Math.max(difference, Math.abs(a.lufs - b.lufs));
    shortest = Math.min(shortest, a.durationMs);
  }
  check("maxDeltaLU", difference, "<=", 0.5);
  check("minClipMs", shortest, ">=", 10000);
  return { pairs, levels };
}

function firstUse(raw, people, check) {
  const histories = new Map();
  for (const row of raw.monitoring) {
    record(row, "id startMs endMs initial changes", "monitoring");
    need(!histories.has(row.id) && row.initial === "off" && Array.isArray(row.changes), "monitoring");
    histories.set(row.id, row);
  }
  let completed = 0;
  let unintended = 0;
  const users = [...people.values()].filter((person) => person.firstUser);
  need(raw.sessions.length === users.length && histories.size === users.length, "sessionCount");
  for (const row of raw.sessions) {
    record(row, "id startMs endMs actions", "sessions");
    const user = people.get(row.id);
    const history = histories.get(row.id);
    need(
      user?.firstUser &&
        user.endMs === undefined &&
        history &&
        history.startMs === row.startMs &&
        history.endMs === row.endMs &&
        Array.isArray(row.actions) &&
        row.actions.length > 0,
      "session",
    );
    let previous = time(row.startMs, user.consentMs, "sessions.startMs");
    let accidental = false;
    for (const event of history.changes) {
      record(event, "atMs route requested", "monitoring.changes");
      previous = time(event.atMs, previous, "monitoring.atMs");
      need(
        previous <= row.endMs &&
          ["off", "headphones", "speaker"].includes(event.route) &&
          typeof event.requested === "boolean",
        "route",
      );
      if (event.route === "speaker" && !event.requested) accidental = true;
    }
    if (accidental) unintended++;
    previous = row.startMs;
    let done = 0;
    for (const event of row.actions) {
      record(event, "atMs task actor outcome", "actions");
      previous = time(event.atMs, previous, "actions.atMs");
      need(event.actor === row.id && event.task === tasks[done] && ["done", "failed"].includes(event.outcome), "task");
      if (event.outcome === "failed") need(event === row.actions.at(-1), "failure");
      else done++;
    }
    user.endMs = time(row.endMs, previous, "sessions.endMs");
    if (done === tasks.length) completed++;
  }
  check("firstUsers", users.length, ">=", 6);
  check("completed", completed, ">=", 5);
  check("unintendedSpeakerUsers", unintended, "<=", 0);
}

function listening(raw, people, pairs, levels, check) {
  const ballots = new Map();
  const seeds = new Set();
  const trials = new Set();
  const votes = Object.fromEntries(categories.map((key) => [key, { total: 0, target: 0, neutral: 0, severe: 0 }]));
  for (const row of raw.ballots) {
    record(row, "id trialId choice severeDefects atMs", "ballots");
    need(
      !ballots.has(row.trialId) &&
        ["A", "B", "neutral"].includes(row.choice) &&
        Array.isArray(row.severeDefects) &&
        row.severeDefects.every((defect) => ["pop", "cutWord", "metallic", "other"].includes(defect)),
      "ballot",
    );
    ballots.set(row.trialId, row);
  }
  const listeners = [...people.values()].filter((person) => person.listener);
  need(raw.presentation.length === listeners.length && ballots.size === listeners.length * pairs.size, "coverage");
  for (const row of raw.presentation) {
    record(row, "id seed trials", "presentation");
    const listener = people.get(row.id);
    need(
      listener?.listener && !listener.heard && Array.isArray(row.trials) && row.trials.length === pairs.size,
      "listener",
    );
    listener.heard = true;
    distinct(seeds, row.seed, "seed");
    // 从独立预登记的种子复算顺序和 A/B 摆位；投票人只见 A/B，目标键不在票内。
    const order = [...pairs.values()]
      .map((pair) => ({ pair, rank: hash([row.seed, "order", pair.pairId]) }))
      .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    let previous = listener.endMs ?? listener.consentMs;
    for (const [index, trial] of row.trials.entries()) {
      record(trial, "trialId pairId startMs labels A B", "trial");
      distinct(trials, trial.trialId, "trialId");
      const { pair } = order[index];
      const target = hash([row.seed, "side", pair.pairId])[0] < "8" ? "A" : "B";
      need(
        trial.pairId === pair.pairId &&
          trial.labels === "A/B" &&
          trial[target] === pair.target &&
          trial[target === "A" ? "B" : "A"] === pair.baseline,
        "randomization",
      );
      const start = time(trial.startMs, previous, "trial.startMs");
      const ballot = ballots.get(trial.trialId);
      need(ballot?.id === row.id, "ballot.id");
      previous = time(ballot.atMs, start, "ballot.atMs");
      need(previous - start >= 2 * levels.get(pair.target).durationMs, "playback");
      const count = votes[pair.category];
      count.total++;
      if (ballot.choice === target) count.target++;
      if (ballot.choice === "neutral") count.neutral++;
      if (ballot.severeDefects.length) count.severe++;
    }
  }
  check("listeners", listeners.length, ">=", 12);
  for (const [category, count] of Object.entries(votes)) {
    if (!count.total) continue;
    check(`${category}.targetRate`, count.target / count.total, ">=", 0.7);
    check(`${category}.severeRate`, count.severe / count.total, "<=", 0.05);
  }
  return votes;
}

export function recomputeT04(raw, cell, witnesses) {
  if (!supportsT04(cell) || raw === null || raw === undefined) return null;
  record(raw, [...headers, ...Object.keys(roles)].join(" "), "raw");
  need(raw.test === "T04" && raw.version === 1 && raw.mode === "human", "mode");
  for (const key of identity.split(" ")) {
    if (key !== "round") need(typeof raw[key] === "string" && raw[key].trim(), key);
    if (["cellId", "round", "face", "client"].includes(key)) need(raw[key] === cell[key], key);
  }
  for (const role of Object.keys(roles)) need(Array.isArray(raw[role]), role);
  const witnessed = corroborate(raw, witnesses);
  if (!raw.enrollment.length && !raw.ballots.length && !raw.sessions.length) return null;
  const checks = [];
  function check(metric, actual, operator, threshold) {
    need(Number.isFinite(actual), metric);
    checks.push({
      metric,
      actual,
      operator,
      threshold,
      pass: operator === ">=" ? actual >= threshold : actual <= threshold,
    });
  }
  const people = participants(raw);
  const { pairs, levels } = materials(raw, check);
  firstUse(raw, people, check);
  const votes = listening(raw, people, pairs, levels, check);
  if (!witnessed || !raw.ballots.length || !raw.sessions.length) return null;
  return {
    mode: raw.mode,
    sampleCount: raw.ballots.length + raw.sessions.length,
    votes,
    checks,
    pass: checks.every((item) => item.pass),
  };
}
