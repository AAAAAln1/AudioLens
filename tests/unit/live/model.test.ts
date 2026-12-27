// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { effectScope, shallowReactive } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APPROVAL_TTL_MS } from "../../../src/app/agent-approval";
import { measure, useModel, type ModelProps } from "../../../src/app/live/model";
import { goals, modelTimeout, suggest } from "../../../src/app/live/modelGateway";
import { validSnapshot, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import ModelAssist from "../../../src/ui/live/ModelAssist.vue";
import { modelText as t } from "../../../src/ui/i18n/catalog/modelAssist";

const native = vi.hoisted(() => vi.fn(() => true));
vi.mock("../../../src/app/live/nativeGate", () => ({ nativeAvailable: native }));
const id = "custom:12345678-1234-abcd-1234-567890abcdef";
const profile = { id, name: "Test", modelId: "unit", url: "https://test.invalid/private" };
const reply = (content = '{"param":"input.gainDb","deltaDb":1}') =>
  Response.json({ model: id, choices: [{ message: { content } }] });
const gateway = () => vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ models: [profile] }));
const scopes: ReturnType<typeof effectScope>[] = [];
function snapshot(overrides: Partial<NativeSnapshot> = {}) {
  const s: NativeSnapshot = {
    channelId: "main",
    sessionId: "private-session",
    state: "running",
    mode: "monitor",
    inputId: "a".repeat(64),
    outputId: "b".repeat(64),
    inputRate: 48000,
    inputChannels: 2,
    inputPeriodFrames: 128,
    rate: 48000,
    periodFrames: 128,
    bufferFrames: 256,
    sequence: 10,
    frame: "9007199254740993",
    callbacks: 100,
    epoch: 3,
    revision: 4,
    recording: "off",
    emergency: false,
    params: { "input.gainDb": -2, bass: 3 },
    levels: [
      [0.1, 0.2, 0.3, 0.4],
      [0.2, 0.2, 0.4, 0.5],
      [0.1, 0.1, 0.2, 0.2],
    ],
    ...overrides,
  };
  if (s.mode === "silence") delete s.levels;
  expect(validSnapshot(s, s.sessionId)).toBe(true);
  return s;
}
function props(): ModelProps {
  return shallowReactive({
    snapshot: snapshot(),
    disabled: false,
    edit: vi.fn(async () => {}),
    caps: {
      "input.gainDb": {
        supported: true,
        authorization: "granted",
        range: [-24, 24],
        backend: "native",
        reasonCode: null,
      },
    },
  } as ModelProps);
}
async function setup() {
  const scope = effectScope(),
    host = props(),
    net = gateway();
  scopes.push(scope);
  const ui = scope.run(() => useModel(host, net))!;
  await ui.load();
  ui.model.value = id;
  ui.text.value = goals[0][0];
  ui.prepare();
  expect(ui.sample.value?.rmsDb).toBe(-16);
  expect(net).toHaveBeenCalledTimes(1);
  return { host, net, ui };
}
beforeEach(() => {
  native.mockReturnValue(true);
  document.head.innerHTML = '<meta name="audiolens-local-agent" content="1">';
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("no network")));
});
afterEach(() => {
  scopes.splice(0).forEach((s) => s.stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
});

it("仅授权 N 快照与网关同时存在才展示，挂载和预览不会自动发送", async () => {
  const host = props(),
    net = gateway().mockResolvedValueOnce(reply());
  vi.stubGlobal("fetch", net);
  native.mockReturnValue(false);
  const web = mount(ModelAssist, { props: host });
  expect(web.find("section").exists()).toBe(false);
  web.unmount();
  native.mockReturnValue(true);
  document.head.innerHTML = "";
  const offline = mount(ModelAssist, { props: host });
  expect(offline.find("section").exists()).toBe(false);
  offline.unmount();
  document.head.innerHTML = '<meta name="audiolens-local-agent" content="1">';
  const panel = mount(ModelAssist, { props: host });
  const click = async (label: string) => {
    await panel
      .findAll("button")
      .find((b) => b.text() === label)!
      .trigger("click");
    await flushPromises();
  };
  expect(net).not.toHaveBeenCalled();
  await click(t.load);
  const [model, text] = panel.findAll("select");
  await model!.setValue(id);
  await text!.setValue(goals[0][0]);
  await click(t.prepare);
  expect(panel.text()).toContain("text = 提高输入增益 · rmsDb = -16");
  expect(net).toHaveBeenCalledOnce();
  await click(t.send);
  const [url, init] = net.mock.calls[1]!;
  expect(url).toBe("/api/agent");
  expect(init).toMatchObject({ credentials: "omit", mode: "same-origin", redirect: "error" });
  const body = JSON.parse(String(init!.body));
  expect(body.model).toBe(id);
  expect(body.messages).toHaveLength(2);
  const userContent = body.messages[1].content as string;
  // 首行是只含 text 与 rmsDb 的 JSON；提示约束附在其后（上游可能丢弃 system 消息）。
  expect(JSON.parse(userContent.split("\n")[0]!)).toEqual({ text: goals[0][0], rmsDb: -16 });
  expect(userContent).toContain("只输出一个 JSON 对象");
  expect(String(init!.body)).not.toMatch(/private|aaaaaaa|bbbbbbb|900719|levels|params|test.invalid/);
  expect(panel.text()).toContain("-2 → -1 dB");
  expect(host.edit).not.toHaveBeenCalled();
  await click(t.approve);
  expect(host.edit).toHaveBeenCalledWith({ "input.gainDb": -1 });
  expect(panel.text()).toContain(t.pending);
  panel.unmount();
});

it("拒绝静音模式、无信号、缺行、非有限、合并回执和过期电平", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const s = snapshot();
  expect(measure({ ...s })).toBeUndefined();
  expect(measure(snapshot({ levels: null }))).toBeUndefined();
  expect(measure(snapshot({ mode: "silence", inputId: null }))).toBeUndefined();
  const bad = snapshot();
  bad.levels![0].fill(0);
  expect(measure(bad)).toBeUndefined();
  bad.levels![0] = [0.1, 0.1, NaN, 0.1];
  expect(measure(bad)).toBeUndefined();
  bad.levels!.pop();
  expect(measure(bad)).toBeUndefined();
  vi.advanceTimersByTime(3000);
  expect(measure(s)).toBeUndefined();
});

it.each(["C:\\private.wav", "设备名", "密钥", "增强低音\n其他内容", "任意".repeat(300)])(
  "拒绝未列出的外发文本 %#",
  async (text) => {
    const net = vi.fn<typeof fetch>();
    await expect(suggest(id, text, -20, new AbortController().signal, net)).rejects.toThrow();
    expect(net).not.toHaveBeenCalled();
  },
);
it.each(goals)("目标与调节方向绑定 %s", async (text, param, sign) => {
  const net = vi.fn<typeof fetch>().mockResolvedValue(reply(JSON.stringify({ param, deltaDb: sign * 0.1 })));
  expect(await suggest(id, text, -20, new AbortController().signal, net)).toMatchObject({ param, delta: sign * 0.1 });
});
it.each([
  "broken",
  "null",
  "{}",
  '{"param":"mute","deltaDb":1}',
  ...[0, -1, 3.1, 0.11, "1", null].map((deltaDb) => JSON.stringify({ param: "input.gainDb", deltaDb })),
  '{"param":"input.gainDb","deltaDb":1,"record":1}',
  '{"param":"input.gainDb","deltaDb":999,"deltaDb":1}',
])("无效响应不产生预览或写入 %#", async (content) => {
  const { host, net, ui } = await setup();
  net.mockResolvedValueOnce(reply(content));
  await ui.send();
  expect(ui.approval.value).toBeUndefined();
  expect(host.edit).not.toHaveBeenCalled();
});
it("断线不重试，不回显网关错误", async () => {
  const { net, ui } = await setup();
  net.mockRejectedValueOnce(Error("private"));
  await ui.send();
  await ui.send();
  expect(net).toHaveBeenCalledTimes(2);
  expect(ui.status.value).toBe("failed");
});
it("60 秒响应即使无视取消也不能进入预览", async () => {
  vi.useFakeTimers();
  const { net, host, ui } = await setup();
  net.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(reply()), 60000)));
  const request = ui.send();
  await vi.advanceTimersByTimeAsync(modelTimeout);
  await request;
  expect(ui.status.value).toBe("timeout");
  expect(net.mock.calls[1]![1]!.signal!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(60000);
  expect(ui.approval.value).toBeUndefined();
  expect(host.edit).not.toHaveBeenCalled();
});
it("定时器未调度也按截止时间拒绝", async () => {
  vi.useFakeTimers();
  const { net, ui } = await setup();
  net.mockResolvedValueOnce(reply());
  const pending = ui.send();
  vi.setSystemTime(Date.now() + modelTimeout);
  await pending;
  expect(ui.status.value).toBe("timeout");
  expect(ui.approval.value).toBeUndefined();
});
it.each(["revision", "epoch", "session", "disabled", "cancel", "emergency", "model", "cap"])(
  "请求中途变更 %s",
  async (change) => {
    const { net, host, ui } = await setup();
    net.mockResolvedValueOnce(reply());
    const pending = ui.send();
    if (change === "revision") host.snapshot = snapshot({ revision: 5 });
    if (change === "epoch") host.snapshot = snapshot({ epoch: 4 });
    if (change === "session") host.snapshot = snapshot({ sessionId: "new" });
    if (change === "disabled") host.disabled = true;
    if (change === "cancel") ui.cancel();
    if (change === "emergency") host.snapshot = snapshot({ emergency: true });
    if (change === "model") ui.model.value = "";
    if (change === "cap") host.caps = {};
    await pending;
    expect(ui.approval.value).toBeUndefined();
    expect(host.edit).not.toHaveBeenCalled();
  },
);
it.each(["expired", "forged", "revision", "peak", "range"])("应用前复核 %s", async (change) => {
  vi.useFakeTimers();
  const { net, host, ui } = await setup();
  net.mockResolvedValueOnce(reply());
  await ui.send();
  const request = ui.approval.value!;
  expect(request).toBeDefined();
  if (change === "expired") {
    vi.advanceTimersByTime(APPROVAL_TTL_MS);
    host.snapshot = snapshot();
  }
  if (change === "revision") host.snapshot = snapshot({ revision: 5 });
  if (change === "peak") host.snapshot.levels![2][3] = 0.99;
  if (change === "range") host.caps["input.gainDb"]!.range = [-24, -2];
  await ui.approve(change === "forged" ? { ...request, args: {} } : request);
  await ui.approve(request);
  expect(host.edit).not.toHaveBeenCalled();
});
it("一次审批、等待回读、复测和独立批准逆向事务", async () => {
  const { net, host, ui } = await setup();
  net.mockResolvedValueOnce(reply());
  await ui.send();
  const request = ui.approval.value!;
  await Promise.all([ui.approve(request), ui.approve(request)]);
  expect(host.edit).toHaveBeenCalledOnce();
  expect(ui.confirmed.value).toBeUndefined();
  ui.undo();
  expect(ui.approval.value).toBeUndefined();
  host.snapshot = snapshot({ revision: 5, params: { "input.gainDb": -1 }, frame: "9007199254740994" });
  ui.check();
  expect(ui.retest.value?.outputDb).toBe(-20);
  ui.undo();
  expect(host.edit).toHaveBeenCalledOnce();
  await ui.approve(ui.approval.value!);
  expect(host.edit).toHaveBeenLastCalledWith({ "input.gainDb": -2 });
  expect(net).toHaveBeenCalledTimes(2);
});
