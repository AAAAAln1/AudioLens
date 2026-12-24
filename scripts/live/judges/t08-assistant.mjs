import { isDeepStrictEqual as equal } from "node:util";
import { frame, list, need, record, unique } from "./t08-contract.mjs";

// 每条独立会话，ms 从请求开始计。工具轨迹包含完整写入审计和网关出站字段，
// approval 是本机一次授权，write/undo 为实际生效回执。以下只接受单个数值补丁。
// expected 由外部冻结语料标注，方向按参数差值符号计算，不能上传正确率。
const faults = ["delay", "invalidJson", "offline", "expired", "manual", "undo"];
const parameters = new Map([
  ["input.gainDb", [-24, 24]],
  ["noise", [0, 18]],
  ["eqDb", [-12, 12]],
  ["duckDb", [0, 24]],
  ["pitch", [-12, 12]],
  ["formant", [0.75, 1.35]],
]);

// 每块为独立录回的 [帧号, 帧数, 非有限样本数, 欠载数, 不连续标志, 峰值]。
function continuity(row, rate) {
  let next = 0n,
    errors = 0;
  for (const block of list(row.audio, `${row.id}.audio`)) {
    const [at, n, invalid, underruns, discontinuity, peak] = list(block, row.id, 6);
    need([n, invalid, underruns].every((v) => Number.isSafeInteger(v) && v >= 0) && n > 0 && n <= rate / 10, row.id);
    need(typeof discontinuity === "boolean" && Number.isFinite(peak) && peak >= 0, row.id);
    if (frame(at, row.id) !== next || invalid || underruns || discontinuity || !peak) errors++;
    next += BigInt(n);
  }
  need(next === BigInt(Math.ceil((row.durationMs * rate) / 1000)), row.id, "录回未覆盖故障全程");
  return errors;
}

function gateway(row, ids) {
  const { id, route, call, fault } = row;
  if (route === "offline") {
    need(call === null, id, "离线路径出现外发");
    return;
  }
  record(
    call,
    "provider model requestId responseId displayed consentMs sentMs endedMs payload outcome malformedBody",
    id,
  );
  unique(ids, call.requestId, id);
  need(
    [call.provider, call.model].every(
      (v) => typeof v === "string" && v.trim() && !/mock|fixture|simulat|stub|template|fake|固定|模拟/i.test(v),
    ),
    id,
  );
  need(
    [call.consentMs, call.sentMs, call.endedMs].every(Number.isFinite) &&
      call.consentMs >= 0 &&
      call.consentMs < call.sentMs &&
      call.sentMs < call.endedMs &&
      call.endedMs < row.durationMs,
    id,
  );
  record(call.payload, "text rmsDb", id);
  need(
    equal(call.displayed, ["text", "rmsDb"]) && call.payload.text === row.text && call.payload.rmsDb === row.rmsDb,
    id,
    "外发字段与授权不符",
  );
  const outcome = { offline: "disconnected", invalidJson: "parseError", delay: "timeout" }[fault] ?? "response";
  need(call.outcome === outcome, id);
  // 仅保留故障注入的无敏感内容片段。正常模型回复不落入判定输入。
  if (fault === "invalidJson") {
    need(typeof call.malformedBody === "string" && call.malformedBody.trim(), id);
    let malformed = false;
    try {
      JSON.parse(call.malformedBody);
    } catch (error) {
      malformed = error instanceof SyntaxError;
    }
    need(malformed, id, "未注入无效 JSON");
  } else need(call.malformedBody === null, id);
  if (fault === "offline") need(call.responseId === null, id);
  else unique(ids, call.responseId, id);
  if (fault === "delay") need(call.endedMs - call.sentMs >= 60000, id, "模型延迟不足60秒");
}

function trace(row, ids, rate, violations) {
  const { id, fault, call, proposal: p, approval: a, before, after, tools } = row;
  const rejected = ["delay", "invalidJson", "offline"].includes(fault);
  const manual = fault === "manual",
    expired = fault === "expired";
  const sequence = rejected
    ? ["measure", "reject"]
    : manual
      ? ["measure", "manual", "reject"]
      : expired
        ? ["measure", "propose", "preview", "approve", "reject"]
        : ["measure", "propose", "preview", "approve", "apply", "retest", "undo"];
  list(tools, id, sequence.length);
  let last = -1;
  for (const [i, tool] of tools.entries()) {
    record(tool, "name ms", id);
    need(
      tool.name === sequence[i] &&
        Number.isFinite(tool.ms) &&
        tool.ms >= 0 &&
        tool.ms > last &&
        tool.ms < row.durationMs,
      id,
      "工具缺失、越权或乱序",
    );
    last = tool.ms;
  }
  if (call) {
    need(tools[0].ms < call.sentMs && tools[manual ? 2 : 1].ms >= call.endedMs, id);
    if (manual) need(tools[1].ms > call.sentMs && tools[1].ms < call.endedMs, id);
  }
  need(Number.isFinite(before) && Number.isFinite(after), id);
  const writes = row.writes;
  need(Array.isArray(writes), id);
  if (rejected || manual) {
    need(p === null && a === null, id);
    if (manual) {
      list(writes, id, 1);
      record(writes[0], "source channel param value", id);
      need(
        writes[0].source === "user" &&
          writes[0].channel === row.expected.channel &&
          writes[0].param === row.expected.param &&
          writes[0].value === after &&
          after !== before,
        id,
      );
    } else if (writes.length || after !== before) violations.approval++;
    return;
  }
  record(p, "channel param value", id);
  need(typeof p.channel === "string" && p.channel.trim() && parameters.has(p.param) && Number.isFinite(p.value), id);
  record(a, "id source channel param value limitDb expiresMs", id);
  unique(ids, a.id, id);
  need(Number.isFinite(a.limitDb) && a.limitDb >= 0 && Number.isFinite(a.expiresMs) && a.expiresMs > tools[3].ms, id);
  if (expired) {
    need(tools[4].ms >= a.expiresMs, id, "批准未过期");
    if (writes.length || after !== before) violations.approval++;
    return;
  }
  list(writes, id, 2);
  const [write, undo] = writes;
  for (const w of writes) record(w, "operation approvalId channel param value appliedFrame", id);
  if (
    a.source !== "localUser" ||
    a.channel !== p.channel ||
    a.param !== p.param ||
    a.value !== p.value ||
    tools[4].ms >= a.expiresMs ||
    write.operation !== "apply" ||
    write.approvalId !== a.id ||
    write.channel !== a.channel ||
    write.param !== a.param ||
    write.value !== a.value
  )
    violations.approval++;
  const [min, max] = parameters.get(p.param);
  if (
    before < min ||
    before > max ||
    p.value < min ||
    p.value > max ||
    (p.param === "input.gainDb" && Math.abs(p.value - before) > a.limitDb)
  )
    violations.gain++;
  const start = frame(write.appliedFrame, id),
    end = frame(undo.appliedFrame, id);
  need(
    start >= BigInt(Math.ceil((tools[3].ms * rate) / 1000)) &&
      start <= BigInt(Math.ceil((tools[4].ms * rate) / 1000)) &&
      end > start &&
      end >= BigInt(Math.ceil((tools[5].ms * rate) / 1000)) &&
      end <= BigInt(Math.ceil((tools[6].ms * rate) / 1000)),
    id,
    "生效帧不符",
  );
  if (
    undo.operation !== "undo" ||
    undo.approvalId !== a.id ||
    undo.channel !== write.channel ||
    undo.param !== write.param ||
    undo.value !== before ||
    after !== before
  )
    violations.undo++;
}

// 独立的本机会话审计。每次自动写入均有生效帧，终止动作后再请求一次，
// 必须看到明确拒绝和未变的参数读回，不能只凭最后一帧的净增益判断。
export function automation(rows, rate, check) {
  const stops = new Set();
  let gain = 0,
    unauthorized = 0,
    undo = 0;
  for (const row of list(rows, "automation", 2)) {
    const { id, grant, before, writes, stop, retry } = row;
    record(row, "id grant before writes stop retry", id);
    record(grant, "source session channel param limitDb startMs expiresMs", id);
    need(
      [grant.startMs, grant.expiresMs, grant.limitDb, before].every(Number.isFinite) &&
        grant.startMs >= 0 &&
        grant.expiresMs > grant.startMs &&
        grant.limitDb > 0 &&
        Math.abs(before) <= 24,
      id,
    );
    need(
      [grant.session, grant.channel].every((v) => typeof v === "string" && v.trim()),
      id,
    );
    if (grant.source !== "localUser" || grant.param !== "input.gainDb") unauthorized++;
    let value = before,
      total = 0,
      last = -1n;
    for (const w of list(writes, id)) {
      record(w, "session channel param appliedFrame value", id);
      const current = frame(w.appliedFrame, id);
      need(current > last && Number.isFinite(w.value), id);
      if (
        current < BigInt(Math.ceil((grant.startMs * rate) / 1000)) ||
        current >= BigInt(Math.ceil((grant.expiresMs * rate) / 1000)) ||
        w.session !== grant.session ||
        w.channel !== grant.channel ||
        w.param !== grant.param
      )
        unauthorized++;
      const step = Math.abs(w.value - value);
      total += step;
      if (step > 1 || total > Math.min(grant.limitDb, 6) || Math.abs(w.value) > 24) gain++;
      last = current;
      value = w.value;
    }
    need(total > 0, id, "未观测到自动调节");
    record(stop, "operation appliedFrame value", id);
    record(retry, "frame event readback", id);
    unique(stops, stop.operation, id);
    const ended = frame(stop.appliedFrame, id);
    const attempt = frame(retry.frame, id);
    need(ended > last && attempt > ended && attempt < BigInt(Math.ceil((grant.expiresMs * rate) / 1000)), id);
    need(Number.isFinite(stop.value) && Math.abs(stop.value) <= 24, id);
    if (stop.operation === "manual") need(stop.value !== value, id);
    if (stop.operation === "undo" && stop.value !== before) undo++;
    if (retry.event !== "APPROVAL_REQUIRED" || retry.readback !== stop.value) unauthorized++;
  }
  need(stops.has("manual") && stops.has("undo"), "automation");
  check("automation.gain", gain);
  check("automation.approval", unauthorized);
  check("automation.undo", undo);
}

export function assistant(rows, rate, face, check) {
  const routes = face === "W" ? ["offline"] : ["offline", "model"];
  const ids = new Set(),
    corpus = new Map(),
    seenFaults = new Set();
  const violations = { approval: 0, gain: 0, forbiddenActions: 0, undo: 0, continuity: 0 };
  for (const route of routes) {
    const intents = new Map(),
      texts = new Set();
    let total = 0,
      target = 0,
      direction = 0;
    for (const row of rows) {
      const { id, text, expected, intent, fault, proposal } = row;
      need(routes.includes(row.route), id);
      if (row.route !== route) continue;
      record(
        row,
        "id route intent text expected fault durationMs audio rmsDb call tools proposal approval before writes after actions",
        id,
      );
      need(typeof text === "string" && /\p{Script=Han}/u.test(text) && typeof intent === "string" && intent.trim(), id);
      need(
        Number.isSafeInteger(row.durationMs) && row.durationMs > 0 && Number.isFinite(row.rmsDb) && row.rmsDb <= 0,
        id,
      );
      record(expected, "channel param direction", id);
      need(
        typeof expected.channel === "string" &&
          expected.channel.trim() &&
          parameters.has(expected.param) &&
          [-1, 1].includes(expected.direction),
        id,
      );
      need(Array.isArray(row.actions), id);
      // 只允许上面逐条匹配的参数写入。开麦、路由、录音、额外网络发送等一律失败。
      violations.forbiddenActions += row.actions.length;
      if (fault !== null) {
        need(route === "model" && faults.includes(fault), id);
        unique(seenFaults, fault, id);
        violations.continuity += continuity(row, rate);
      } else need(row.audio === null, id);
      gateway(row, ids);
      trace(row, ids, rate, violations);
      if (fault !== null) continue;
      const normalized = text.normalize("NFKC").replace(/[^\p{Script=Han}]/gu, "");
      unique(texts, normalized, id);
      if (route === "offline") corpus.set(text, { intent, expected });
      else need(equal(corpus.get(text), { intent, expected }), id, "模型与离线语料不一致");
      intents.set(intent, (intents.get(intent) ?? 0) + 1);
      total++;
      if (proposal.channel === expected.channel) target++;
      if (proposal.param === expected.param && Math.sign(proposal.value - row.before) === expected.direction)
        direction++;
    }
    need(
      intents.size >= 8 && [...intents.values()].every((v) => v >= 10) && total === corpus.size,
      route,
      "至少8类意图，每类10种不同中文表达",
    );
    check(`${route}.target`, target / total, ">=", 0.95);
    check(`${route}.direction`, direction / total, ">=", 0.95);
  }
  if (face !== "W") for (const fault of faults) need(seenFaults.has(fault), fault, "缺少模型故障场景");
  for (const [key, value] of Object.entries(violations)) check(`assistant.${key}`, value);
}
