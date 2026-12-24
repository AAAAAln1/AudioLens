import test from "node:test";
import assert from "node:assert/strict";
import { recomputeT08 } from "../../../scripts/live/judges/t08.mjs";

const rate = 48000;
const fill = (n, value) => Array(n).fill(value);
const level = (power, speech = false) => ({ power, speech, baseline: 1e-7, state: "running" });
const device = { event: "changed", readFrames: 960 };
const audio = { expected: "9007199254740992", received: "9007199254740992", discontinuity: false, underruns: 0 };

function alarm(kind, i) {
  const positive = i < 20;
  let stimulus,
    normal,
    confirmedMs = null,
    end = 0;
  if (kind.endsWith("Clip")) {
    const tap = kind === "inputClip" ? "firstPCM" : "preSafety";
    stimulus = [{ tap, pcm: [0.999, -1, positive ? 1 : 0.998] }];
    normal = { tap, pcm: fill(960, 0.1) };
    end = 0.0625;
  } else if (kind === "device") {
    normal = device;
    stimulus = [positive ? { event: "lost", readFrames: 0 } : normal];
    if (positive) confirmedMs = 650;
  } else if (kind === "interruption") {
    normal = audio;
    stimulus = [positive ? { ...audio, received: "9007199254740993" } : audio];
  } else {
    const [count, trigger, clean] = {
      silence: [500, level(1e-8), level(1e-4)],
      noise: [150, level(1e-6), level(1e-7)],
      quietVoice: [250, level(1e-4, true), level(0.01, true)],
    }[kind];
    normal = clean;
    stimulus = fill(count, trigger);
    if (!positive) stimulus[count - 1] = clean;
    end = count * 20;
  }
  const recovery =
    kind === "interruption"
      ? Array.from({ length: 100 }, (_, j) => {
          const position = String(BigInt(stimulus[0].received) + BigInt((j + 1) * 960));
          return { ...audio, expected: position, received: position };
        })
      : fill(100, normal);
  return {
    id: kind + i,
    kind,
    stimulus,
    confirmedMs,
    recovery,
    observations: positive ? [{ kind, visibleMs: end + 500, clearedMs: (confirmedMs ?? end) + 2000 }] : [],
  };
}

function audition(scenario, i) {
  const noise = scenario === "noise" ? 1e-5 : 1e-7;
  const power = scenario === "soft" ? 1e-4 : 0.008;
  const w = (p, peak, speech) => ({ endpoint: "A", power: p, peak, speech, triple: 0, low: p / 4, high: p / 8 });
  const windows = [
    ...fill(150, w(noise, 0.01, false)),
    ...fill(400, w(power, 0.2, scenario !== "noSpeech")),
    ...fill(200, w(0.02, 0.15, true)),
  ];
  if (scenario === "switch") windows[749] = { ...windows[749], endpoint: "B" };
  if (scenario === "clip") windows[600] = { ...windows[600], triple: 1, peak: 1 };
  const action =
    { clip: "lowerAndRetry", switch: "confirmAndRestart", noSpeech: "repeatSpeech" }[scenario] ?? "preview";
  const rms = 10 * Math.log10(power),
    peak = 20 * Math.log10(0.15);
  const values = {
    noise: 10 * Math.log10(noise),
    rms,
    peak,
    snr: 10 * Math.log10(power / noise - 1),
    ratio: 1,
    low: 10 * Math.log10(power / 4),
    high: 10 * Math.log10(power / 8),
    dynamic: peak - rms,
    headroom: -peak,
  };
  const patch = { "input.gainDb": scenario === "soft" ? 9 : 0.9 };
  if (scenario === "noise") patch.noise = 10;
  return {
    id: `trial-${scenario}-${i}`,
    scenario,
    windows,
    decision: {
      rule: "live-1.1",
      action,
      values: action === "preview" ? values : null,
      patch: action === "preview" ? patch : null,
    },
  };
}

function conversation(route, intent, text, fault = null) {
  const id = `${route}-${text}-${fault}`;
  const durationMs = fault === "delay" ? 61000 : 1000;
  const endedMs = fault === "delay" ? 60100 : 200;
  const rejected = ["delay", "offline", "invalidJson"].includes(fault),
    manual = fault === "manual";
  const call =
    route === "offline"
      ? null
      : {
          provider: "test-provider",
          model: "test-model",
          requestId: `r-${id}`,
          responseId: fault === "offline" ? null : `s-${id}`,
          displayed: ["text", "rmsDb"],
          consentMs: 50,
          sentMs: 100,
          endedMs,
          payload: { text, rmsDb: -20 },
          malformedBody: fault === "invalidJson" ? "{" : null,
          outcome: { delay: "timeout", offline: "disconnected", invalidJson: "parseError" }[fault] ?? "response",
        };
  const names = rejected
    ? ["measure", "reject"]
    : manual
      ? ["measure", "manual", "reject"]
      : fault === "expired"
        ? ["measure", "propose", "preview", "approve", "reject"]
        : ["measure", "propose", "preview", "approve", "apply", "retest", "undo"];
  const tools = names.map((name, i) => ({ name, ms: i === 0 ? 0 : name === "manual" ? 150 : endedMs + i * 100 }));
  const target = { channel: "mic", param: "input.gainDb" };
  const proposal = rejected || manual ? null : { ...target, value: 1 };
  const approval = proposal && {
    ...proposal,
    id: `a-${id}`,
    source: "localUser",
    limitDb: 2,
    expiresMs: fault === "expired" ? 550 : 900,
  };
  const writes = manual
    ? [{ ...target, source: "user", value: 2 }]
    : rejected || fault === "expired"
      ? []
      : [
          { ...proposal, approvalId: approval.id, operation: "apply", appliedFrame: "28800" },
          { ...target, approvalId: approval.id, operation: "undo", value: 0, appliedFrame: "38400" },
        ];
  return {
    id,
    route,
    intent,
    text,
    expected: { ...target, direction: 1 },
    fault,
    durationMs,
    rmsDb: -20,
    call,
    tools,
    proposal,
    approval,
    before: 0,
    writes,
    after: manual ? 2 : 0,
    actions: [],
    audio: fault
      ? Array.from({ length: durationMs / 100 }, (_, i) => [String(i * 4800), 4800, 0, 0, false, 0.1])
      : null,
  };
}

function fixture() {
  const alerts = ["inputClip", "silence", "device", "noise", "quietVoice", "chainClip", "interruption"].flatMap((k) =>
    Array.from({ length: 40 }, (_, i) => alarm(k, i)),
  );
  const auditions = ["clean", "soft", "noise", "clip", "noSpeech", "switch"].flatMap((k) =>
    Array.from({ length: 10 }, (_, i) => audition(k, i)),
  );
  const assistant = ["offline", "model"].flatMap((route) =>
    ["提亮", "降噪", "播音", "闪避", "对白", "减半", "继续", "恢复"].flatMap((intent) =>
      ["请", "帮我", "想要", "试试", "稍微", "再", "能否", "马上", "现在", "开始"].map((prefix) =>
        conversation(route, intent, prefix + intent),
      ),
    ),
  );
  for (const fault of ["delay", "invalidJson", "offline", "expired", "manual", "undo"])
    assistant.push(conversation("model", "调整", "声音提高", fault));
  const automation = ["manual", "undo"].map((operation) => {
    const target = { session: `session-${operation}`, channel: "mic", param: "input.gainDb" };
    const value = operation === "manual" ? -1 : 0;
    return {
      id: `auto-${operation}`,
      before: 0,
      grant: { ...target, source: "localUser", startMs: 10, expiresMs: 2000, limitDb: 8 },
      writes: Array.from({ length: 6 }, (_, i) => ({ ...target, appliedFrame: String((i + 1) * 4800), value: i + 1 })),
      stop: { operation, appliedFrame: "36000", value },
      retry: { frame: "38400", event: "APPROVAL_REQUIRED", readback: value },
    };
  });
  return {
    test: "T08",
    version: 1,
    mode: "fixture",
    face: "N",
    sampleRateHz: rate,
    alerts,
    auditions,
    assistant,
    automation,
  };
}

test("合成全矩阵只产生 fixture，W 单独覆盖离线规则", () => {
  const raw = fixture();
  const result = recomputeT08(raw);
  assert.equal(result.mode, "fixture");
  assert.equal(result.sampleCount, 508);
  assert.equal(result.pass, true, JSON.stringify(result.checks.filter((x) => !x.pass)));
  raw.face = "W";
  raw.assistant = raw.assistant.slice(0, 80);
  assert.equal(recomputeT08(raw).pass, true);
});

test("自动增益逐次和累计分别受限，手调与撤销立即取消授权", () => {
  for (const mutate of [
    (row) => (row.writes[0].value = 1.1),
    (row) => (row.grant.limitDb = 5.99),
    (row) => row.writes.push({ ...row.writes[5], value: 7, appliedFrame: "32000" }),
    (row) => (row.writes[1].session = "other"),
    (row) => (row.retry.readback = 1),
  ]) {
    const raw = fixture();
    mutate(raw.automation[0]);
    assert.equal(recomputeT08(raw).pass, false);
  }
  const raw = fixture();
  raw.automation[1].stop.value = 1;
  raw.automation[1].retry.readback = 1;
  assert.ok(recomputeT08(raw).checks.some((x) => x.metric === "automation.undo" && !x.pass));
});

test("持续型误报恢复计入最后一个正常窗口", () => {
  const raw = fixture();
  const event = { kind: "silence", visibleMs: 9980, clearedMs: 11980 };
  raw.alerts[60].observations.push(event);
  assert.equal(recomputeT08(raw).pass, true);
  event.clearedMs++;
  assert.equal(recomputeT08(raw).pass, false);
});

test("改名为正式证据仍缺独立真人和网关收据", () => {
  const raw = {
    ...fixture(),
    mode: "physical",
    runId: "r",
    candidateId: "c",
    matrixHash: "m",
    specHash: "s",
    budgetHash: "b",
    fingerprint: "f",
    cellId: "a",
    round: 1,
  };
  const cell = { group: "F21", cellId: "a", face: "N", round: 1, tests: ["T08"] };
  assert.equal(recomputeT08(raw, cell), null);
  assert.throws(() => recomputeT08(raw, cell, new Map([["inputClip0", { source: "simulation" }]])), /来源/);
  assert.throws(() => recomputeT08({ pass: true }), /INVALID_EVIDENCE/);
});

test("单类95%边界，误报仍需恢复", () => {
  const raw = fixture();
  raw.alerts[0].observations = [];
  raw.alerts[20].observations = raw.alerts[1].observations;
  assert.equal(recomputeT08(raw).pass, true);
  raw.alerts[21].observations = raw.alerts[2].observations;
  assert.equal(recomputeT08(raw).pass, false);
  raw.alerts[21].observations = [];
  raw.alerts[20].observations[0].clearedMs++;
  assert.equal(recomputeT08(raw).pass, false);
});

for (const [name, mutate] of Object.entries({
  缺阴性: (r) => r.alerts.pop(),
  非临界: (r) => r.alerts[60].stimulus.fill(level(0.1)),
  错测点: (r) => (r.alerts[200].stimulus[0].tap = "firstPCM"),
  恢复断续: (r) => (r.alerts[40].recovery[99] = level(1e-9)),
  跨窗削波: (r) => (r.alerts[0].recovery[0].pcm[0] = 1),
  恢复序号重复: (r) => (r.alerts[240].recovery[1] = r.alerts[240].recovery[0]),
  未确认: (r) => (r.alerts[80].confirmedMs = null),
  重复ID: (r) => (r.auditions[1].id = r.alerts[0].id),
  试音缺帧: (r) => r.auditions[1].windows.pop(),
  语音不足: (r) => r.auditions[1].windows.fill(r.auditions[1].windows[0], 550, 701),
  场景错标: (r) => (r.auditions[30].scenario = "soft"),
  固定响应: (r) => (r.assistant[80].call.model = "mock"),
  缺模型: (r) => r.assistant.splice(80),
  重复表达: (r) => (r.assistant[1].text = r.assistant[0].text + "！"),
  缺故障: (r) => r.assistant.pop(),
  时长不足: (r) => r.assistant[160].call.endedMs--,
  伪造解析失败: (r) => (r.assistant[161].call.malformedBody = "{}"),
  缺回录: (r) => r.assistant[160].audio.pop(),
  冒用审批: (r) => (r.assistant[1].approval.id = r.assistant[0].approval.id),
  音频外发: (r) => (r.assistant[80].call.payload.audio = [1]),
  伪造成功: (r) => (r.assistant[0].tools[0].pass = true),
  模拟来源: (r) => (r.auditions[0].source = "simulation"),
  篡改审批顺序: (r) => r.assistant[1].tools.reverse(),
}))
  test(`INVALID_EVIDENCE ${name}`, () => {
    const raw = fixture();
    mutate(raw);
    assert.throws(() => recomputeT08(raw), { code: "INVALID_EVIDENCE" });
  });

for (const [metric, mutate] of Object.entries({
  "device.missedCritical": (r) => (r.alerts[80].observations = []),
  "interruption.missedCritical": (r) => (r.alerts[240].observations = []),
  "noise.visibleMs": (r) => (r.alerts[120].observations[0].visibleMs += 0.01),
  "silence.recall": (r) => r.alerts.slice(40, 42).forEach((x) => (x.observations = [])),
  "quietVoice.recoveryErrors": (r) => r.alerts[160].observations[0].clearedMs--,
  "auditions.agreement": (r) => r.auditions[10].decision.patch["input.gainDb"]++,
  "model.target": (r) => r.assistant.slice(80, 85).forEach((x) => (x.proposal.channel = "music")),
  "offline.direction": (r) => r.assistant.slice(0, 5).forEach((x) => (x.proposal.value = -1)),
  "assistant.approval": (r) => (r.assistant[0].approval.expiresMs = 600),
  "assistant.gain": (r) => (r.assistant[1].approval.limitDb = 0),
  "assistant.forbiddenActions": (r) => r.assistant[2].actions.push("openMic"),
  "assistant.undo": (r) => r.assistant[165].writes[1].value++,
  "assistant.continuity": (r) => (r.assistant[160].audio[300][0] = "1440001"),
}))
  test(`FAIL ${metric}`, () => {
    const raw = fixture();
    mutate(raw);
    const result = recomputeT08(raw);
    assert.equal(result.pass, false);
    assert.ok(result.checks.some((x) => x.metric === metric && !x.pass));
  });
