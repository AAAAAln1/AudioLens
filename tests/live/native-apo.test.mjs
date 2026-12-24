import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { capabilitiesFor } from "../../scripts/live/native-commands.mjs";
import { PublishedSession } from "../../scripts/live/native-bridge.mjs";
import { lazyEngine } from "../../scripts/live/native-lazy.mjs";
import { validateInput, validApoObservation, routeCheck } from "../../scripts/live/native-route.mjs";
import { approvalRoute } from "../../scripts/live/local-sources.mjs";
import { nativeLaunch, windowsApproval } from "../../scripts/live/native-system.mjs";
import { serveLocal } from "../../scripts/live/local-http.mjs";

const outputId = "b".repeat(64);
const session = "live";
const apoRoute = { kind: "apo", outputId };
const observation = (overrides = {}) => ({
  attached: true,
  reasonCode: null,
  componentPid: 4321,
  generation: "1234605616436508552",
  lockGeneration: 1,
  actualVersion: 2,
  desiredVersion: 2,
  actualMode: 1,
  desiredMode: 1,
  desiredGainDb: 6,
  actualGainDb: 6,
  actualFrame: "0",
  actualProcessed: "960",
  leaseActive: true,
  emergencyLatched: false,
  fault: false,
  sampleRate: 48000,
  channels: 2,
  ...overrides,
});
const snapshot = (apo = observation(), overrides = {}) => ({
  state: "running",
  mode: "apo",
  sessionId: session,
  epoch: 1,
  revision: 0,
  channelId: "main",
  recording: "off",
  outputId,
  inputId: null,
  params: { "apo.eqOn": 1, "apo.eqGainDb": 6 },
  rate: 48000,
  periodFrames: 0,
  bufferFrames: 0,
  frame: "960",
  callbacks: 3,
  emergency: apo.emergencyLatched,
  apo,
  ...overrides,
});

test("APO 路由只绑定单一输出端点，审批使用独立动作与端点环境变量", async () => {
  assert.deepEqual(approvalRoute({ challenge: "", route: apoRoute }, true), apoRoute);
  for (const bad of [
    { kind: "apo" },
    { kind: "apo", outputId: "x" },
    { kind: "apo", outputId, inputId: outputId },
    { kind: "apo", outputId: null },
    { kind: "apo", outputId, micId: outputId },
  ])
    assert.throws(() => approvalRoute({ challenge: "", route: bad }, true), /INVALID_PARAM/);

  const calls = [];
  const { approve } = windowsApproval("engine", async (_exe, args, options) => {
    calls.push({ action: args[1], env: options.env });
    return { stdout: '{"approved":true}\n' };
  });
  assert.equal(await approve("12ABCDEF", new AbortController().signal, false, apoRoute), true);
  assert.equal(calls[0].action, "apo");
  assert.equal(calls[0].env.AUDIOLENS_APO_ID, outputId);
  assert.equal(calls[0].env.AUDIOLENS_SOURCE_ID, undefined);
  assert.equal(calls[0].env.AUDIOLENS_LISTEN_ID, undefined);

  const launch = nativeLaunch("session", { confirmed: true, short: false, apo: apoRoute });
  assert.deepEqual(launch.args, ["host-apo", "session", outputId]);
  assert.deepEqual(launch.env, {});
  assert.equal(launch.matches(snapshot()), true);
  assert.equal(launch.matches({ ...snapshot(), inputId: outputId }), false);
  assert.equal(launch.matches({ ...snapshot(), outputId: "c".repeat(64) }), false);
  assert.equal(launch.matches({ ...snapshot(), playback: { state: "empty" } }), false);
  assert.equal(launch.matches({ ...snapshot(), apo: undefined }), false);
  assert.throws(() => nativeLaunch("session", { confirmed: false, short: false, apo: apoRoute }), /APPROVAL_REQUIRED/);
  for (const options of [
    { outputId },
    { inputId: outputId },
    { short: true },
    { playback: { suppressed: false } },
    { loopback: { kind: "loopback" } },
  ])
    assert.throws(
      () => nativeLaunch("session", { confirmed: true, short: false, apo: apoRoute, ...options }),
      /INVALID_PARAM/,
    );
});

test("APO 快照严格校验：拒绝伪造接入、字段缺失、非 APO 参数与跨模式混入", () => {
  assert.equal(validateInput(snapshot()), true);
  assert.equal(validApoObservation(observation()), true);
  const notLoaded = observation({
    attached: false,
    reasonCode: "APO_NOT_LOADED",
    generation: "0",
    lockGeneration: 0,
    actualVersion: 0,
    desiredVersion: 1,
    actualMode: 0,
    desiredMode: 0,
    desiredGainDb: 0,
    actualGainDb: 0,
    actualFrame: "0",
    actualProcessed: "0",
    leaseActive: false,
    sampleRate: 0,
    channels: 0,
  });
  assert.equal(validateInput(snapshot(notLoaded, { emergency: false })), true);
  for (const bad of [
    { ...observation(), attached: true, generation: "0" },
    { ...observation(), attached: true, reasonCode: "APO_IDLE" },
    { ...observation(), attached: true, lockGeneration: 0 },
    { ...observation(), attached: true, sampleRate: 44101 },
    { ...observation(), attached: true, channels: 0 },
    { ...observation(), actualMode: 2, emergencyLatched: false },
    { ...observation(), actualMode: 0, emergencyLatched: true },
    { ...observation(), actualGainDb: 6.05 },
    { ...observation(), desiredMode: 3 },
    { ...observation(), extra: true },
    Object.fromEntries(Object.entries(observation()).filter(([key]) => key !== "generation")),
  ])
    assert.equal(validateInput(snapshot(bad, { emergency: bad.emergencyLatched ?? false })), false);
  for (const patch of [
    { params: { "apo.eqOn": 1 } },
    { params: { "apo.eqOn": 1, "apo.eqGainDb": 6, bass: 0 } },
    { inputId: "a".repeat(64) },
    { levels: null },
    { periodFrames: 480 },
    { bufferFrames: 960 },
    { playback: { version: 0 } },
    { apo: undefined },
  ])
    assert.equal(validateInput({ ...snapshot(), ...patch }), false);
  // 非 APO 模式不能混入 apo 字段。
  assert.equal(
    validateInput({
      sessionId: session,
      epoch: 1,
      revision: 0,
      channelId: "main",
      recording: "off",
      state: "running",
      mode: "silence",
      inputId: null,
      outputId,
      rate: 48000,
      periodFrames: 0,
      bufferFrames: 0,
      frame: "0",
      callbacks: 1,
      emergency: false,
      params: { "apo.eqOn": 0, "apo.eqGainDb": 0 },
      apo: notLoaded,
    }),
    false,
  );
  const devices = [
    {
      id: outputId,
      kind: "audiooutput",
      roles: ["multimedia"],
      probe: { supported: true, current: { format: { rate: 48000, channels: 2 }, frames: 480 } },
    },
  ];
  assert.equal(routeCheck(snapshot(), devices).output.reasonCode, "APO_ACTIVE");
  assert.equal(routeCheck(snapshot(notLoaded), devices).output.reasonCode, "APO_NOT_ATTACHED");
  assert.equal(routeCheck(snapshot(), []).output.state, "fault");
});

test("能力声明区分 APO 后端与接入状态，未接入时不给 supported", () => {
  const dict = [
    { id: "apo.eqOn", min: 0, max: 1, step: 1 },
    { id: "apo.eqGainDb", min: -12, max: 12, step: 0.1 },
    { id: "bass", min: -12, max: 12, step: 0.1 },
  ];
  const enabled = ["apo.eqOn", "apo.eqGainDb"];
  const attached = capabilitiesFor(dict, { enabled, snapshot: snapshot() });
  assert.equal(attached["apo.eqOn"].backend, "apo");
  assert.equal(attached["apo.eqOn"].supported, true);
  assert.equal(attached["apo.eqOn"].reasonCode, null);
  assert.equal(attached.bass.supported, false);
  assert.equal(attached.bass.backend, "apo");
  assert.equal(attached.bass.reasonCode, "UNSUPPORTED");

  const idleApo = observation({
    attached: false,
    reasonCode: "APO_IDLE",
    fault: false,
    leaseActive: false,
  });
  const idle = capabilitiesFor(dict, { enabled, snapshot: snapshot(idleApo, { emergency: false }) });
  assert.equal(idle["apo.eqOn"].backend, "apo");
  assert.equal(idle["apo.eqOn"].supported, false);
  assert.equal(idle["apo.eqOn"].reasonCode, "APO_IDLE");
  assert.equal(idle["apo.eqGainDb"].supported, false);
});

test("发布通道只以组件实际回写推进 APO 快照，锁存解除需组件证据", () => {
  const initial = snapshot(observation());
  const journal = new PublishedSession(initial);
  assert.equal(journal.snapshot().apo.attached, true);
  // 普通心跳可更新实际观测，但不能改写参数/版本或伪装帧回退。
  const next = snapshot(
    observation({ actualVersion: 3, desiredVersion: 3, actualProcessed: "1440", actualMode: 0, desiredMode: 0 }),
    { frame: "1440", params: { "apo.eqOn": 0, "apo.eqGainDb": 6 } },
  );
  assert.throws(() => journal.refresh(next), /INCOMPLETE_SESSION/);
  const sameParams = snapshot(observation({ actualVersion: 3, desiredVersion: 3, actualProcessed: "1440" }), {
    frame: "1440",
  });
  journal.refresh(sameParams);
  assert.equal(journal.snapshot().apo.actualProcessed, "1440");
  assert.equal(journal.snapshot().frame, "1440");
  // 组件停止回写（空闲/卸载）可以如实转为未接入，不能继续报告已生效。
  journal.refresh({ ...sameParams, apo: observation({ attached: false, reasonCode: "APO_IDLE" }) });
  assert.equal(journal.snapshot().apo.attached, false);
  assert.equal(journal.snapshot().apo.reasonCode, "APO_IDLE");

  // 锁存后的紧急静音只能由组件真实回写证明已解除，普通快照翻转会被拒绝。
  const latchedObs = observation({
    actualVersion: 4,
    desiredVersion: 4,
    actualMode: 2,
    desiredMode: 2,
    emergencyLatched: true,
    leaseActive: false,
  });
  const latched = snapshot(latchedObs, { frame: "1920", emergency: true });
  journal.refresh(latched);
  assert.equal(journal.snapshot().emergency, true);
  assert.equal(journal.snapshot().apo.emergencyLatched, true);
  assert.throws(() => journal.refresh({ ...latched, emergency: false }), /INCOMPLETE_SESSION/);
  // 仅清除布尔但组件仍回写静音/锁存时仍被拒绝。
  assert.throws(
    () =>
      journal.refresh({
        ...latched,
        emergency: false,
        apo: { ...latchedObs, emergencyLatched: false },
      }),
    /INCOMPLETE_SESSION/,
  );
  const clearedObs = observation({
    actualVersion: 5,
    desiredVersion: 5,
    actualMode: 1,
    desiredMode: 1,
    emergencyLatched: false,
    actualGainDb: 6,
  });
  const cleared = snapshot(clearedObs, { frame: "2400", emergency: false });
  journal.refresh(cleared);
  assert.equal(journal.snapshot().emergency, false);
  assert.equal(journal.snapshot().apo.emergencyLatched, false);
  assert.equal(journal.snapshot().apo.actualMode, 1);

  // 生效回执携带组件实际观测字段，帧必须严格递增。
  const receipt = {
    status: "applied",
    requestId: "req-1",
    epoch: 1,
    revision: 1,
    appliedFrame: "2880",
    effectiveValues: { "apo.eqOn": 1, "apo.eqGainDb": 3 },
    apo: clearedObs,
  };
  journal.applied(receipt);
  assert.equal(journal.snapshot().revision, 1);
  assert.equal(journal.snapshot().params["apo.eqGainDb"], 3);
  assert.equal(journal.snapshot().apo.actualGainDb, 6);
  assert.throws(
    () => journal.applied({ ...receipt, requestId: "req-2", revision: 2, appliedFrame: "2880" }),
    /INCOMPLETE_SESSION/,
  );
  // 解除后的紧急静音事件与正常静音路径保持兼容。
  journal.mute({ status: "applied", emergency: true, epoch: 1, revision: 1, appliedFrame: "2881" });
  assert.equal(journal.snapshot().emergency, true);
});

test("解除紧急静音的懒引擎入口拒绝非显式确认且只在有会话时转发", async () => {
  let forwarded = 0;
  const child = {
    snapshot: () => ({ ...snapshot(), sessionId: "s1" }),
    clearEmergencyMute: async (confirm) => {
      forwarded++;
      assert.equal(confirm, true);
      return { status: "applied", cleared: true, emergency: false, appliedFrame: "10", epoch: 1, revision: 0 };
    },
    close: async () => ({ state: "idle", exitCode: 0 }),
  };
  const host = lazyEngine(
    async () => child,
    async () => true,
  );
  assert.throws(() => host.engine.clearEmergencyMute(false), /INVALID_PARAM/);
  assert.throws(() => host.engine.clearEmergencyMute(undefined), /INVALID_PARAM/);
  assert.throws(() => host.engine.clearEmergencyMute(true), /DEVICE_LOST/);
  await host.approve("code", new AbortController().signal, apoRoute);
  const result = await host.engine.clearEmergencyMute(true);
  assert.equal(result.cleared, true);
  assert.equal(forwarded, 1);
  await host.close();
});

test("HTTP 解除接口只接受显式确认与会话匹配，失败不调用引擎", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "audiolens-apo-http-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const page = "<html><head></head></html>";
  await writeFile(join(root, "index.html"), page);
  const files = { "index.html": createHash("sha256").update(page).digest("hex") };
  const clear = t.mock.fn(async () => ({ status: "applied", cleared: true, emergency: false }));
  const engine = {
    snapshot: async () => ({ ...snapshot(), sessionId: "s1", revision: 2, epoch: 1 }),
    clearEmergencyMute: clear,
    subscribe: (_after, send) => {
      send({ sequence: 1 });
      return () => {};
    },
  };
  const { origin, close } = await serveLocal({
    root,
    files,
    engine,
    approve: async () => true,
    assetType: () => null,
  });
  t.after(close);
  const post = (path, body, token) =>
    new Promise((resolve, reject) => {
      const req = request(
        origin,
        {
          path: "/api/live/v1" + path,
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...(token && { Authorization: `Bearer ${token}` }),
          },
        },
        (res) => {
          let text = "";
          res
            .setEncoding("utf8")
            .on("data", (chunk) => (text += chunk))
            .on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const auth = await post("/authorize", { challenge: "ABCDEF12" });
  assert.equal(auth.status, 200);
  const { token } = auth.body;
  for (const bad of [
    {},
    { sessionId: "s1" },
    { sessionId: "s1", confirm: false },
    { sessionId: "s1", confirm: 1 },
    { sessionId: "s1", confirm: true, extra: 1 },
    { confirm: true },
  ])
    assert.equal((await post("/apo/clear-emergency", bad, token)).status, 400);
  assert.equal((await post("/apo/clear-emergency", { sessionId: "s2", confirm: true }, token)).status, 403);
  assert.equal(clear.mock.callCount(), 0);
  engine.clearEmergencyMute = async () => ({ status: "rejected", reasonCode: "UNSUPPORTED", revision: 2 });
  assert.equal((await post("/apo/clear-emergency", { sessionId: "s1", confirm: true }, token)).status, 422);
  engine.clearEmergencyMute = async () => ({ status: "rejected", reasonCode: "TIMEOUT", revision: 2 });
  assert.equal((await post("/apo/clear-emergency", { sessionId: "s1", confirm: true }, token)).status, 504);
  engine.clearEmergencyMute = clear;
  clear.mock.mockImplementation(async (body) => {
    assert.deepEqual(body, { confirm: true });
    return { status: "applied", cleared: true, emergency: false };
  });
  assert.deepEqual(await post("/apo/clear-emergency", { sessionId: "s1", confirm: true }, token), {
    status: 200,
    body: { status: "applied", cleared: true, emergency: false },
  });
  assert.equal(clear.mock.callCount(), 1);
});
