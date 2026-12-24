// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { nativeAvailable } from "../../../src/app/live/nativeGate";
import { transaction, validSnapshot, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import type { Command } from "../../../src/core/live/protocol";
import ModeHost from "../../../src/ui/live/ModeHost.vue";
import LiveConsole from "../../../src/ui/live/LiveConsole.vue";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";

vi.mock("../../../src/App.vue", () => ({
  default: {
    inject: ["openLive"],
    methods: { pause: vi.fn() },
    template: '<button data-testid="open-live" @click="openLive()">Live</button>',
  },
}));
enableAutoUnmount(afterEach);
const sockets: Socket[] = [];
class Socket {
  send = vi.fn();
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  close = vi.fn(() => this.onclose?.());
  event(kind: string, payload: unknown, sequence = 8, revision = 4) {
    this.onmessage?.({
      data: JSON.stringify({ kind, payload, sequence, revision, epoch: 2, frame: "9007199254740995" }),
    });
  }
}
const initial: NativeSnapshot = {
  sessionId: "s1",
  epoch: 2,
  revision: 3,
  sequence: 7,
  state: "running",
  recording: "off",
  emergency: false,
  channelId: "main",
  mode: "silence",
  outputId: "ab".repeat(32),
  inputId: null,
  callbacks: 123,
  params: { "input.gainDb": 0, bass: 0, bypass: 0, "g10.0": 0 },
  rate: 48000,
  frame: "9007199254740993",
  periodFrames: 480,
  bufferFrames: 960,
};
const cap = {
  supported: true,
  backend: "WASAPI",
  authorization: "granted",
  range: [-12, 12],
  reasonCode: null,
} as const;
const caps = { bass: cap, "input.gainDb": cap, "g10.0": cap, bypass: { ...cap, range: [0, 1] } };
const approval = { token: "memory-only", sessionId: "s1", expiresIn: 60 };
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const applied = (requestId: string) => ({
  status: "applied",
  epoch: 2,
  revision: 4,
  requestId,
  effectiveValues: { bass: 2 },
  appliedFrame: "9007199254740994",
});
let state: NativeSnapshot;
let client: ReturnType<typeof nativeClient>;
const network = vi.fn(async (url: string, options: RequestInit) => {
  const path = new URL(url).pathname.replace("/api/live/v1", "");
  switch (path) {
    case "/authorize":
      return reply(approval);
    case "/disconnect":
      return reply({ status: "disconnected" });
    case "/sessions/s1":
      return reply(state);
    case "/devices":
      return reply([
        { id: initial.outputId, label: "本机扬声器", kind: "audiooutput" },
        { id: "cd".repeat(32), label: "本机扬声器", kind: "audiooutput" },
        { id: "private-input", label: "", kind: "audioinput" },
      ]);
    case "/capabilities":
      return reply(caps);
    case "/commands":
      return reply(applied(JSON.parse(String(options.body)).requestId));
    case "/emergency":
      state = { ...state, emergency: true, sequence: 9 };
      return reply({});
    default:
      throw Error("unexpected request");
  }
});
const calls = (path: string) => network.mock.calls.filter(([url]) => url.endsWith(path));
const command = () => JSON.parse(String(calls("/commands")[0]![1].body)) as Command;
beforeEach(() => {
  state = structuredClone(initial);
  client = nativeClient();
  vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", network);
  const meta = document.createElement("meta");
  meta.name = "audiolens-native";
  meta.content = "1";
  document.head.append(meta);
});
afterEach(() => {
  client.close();
  document.head.querySelector('meta[name="audiolens-native"]')?.remove();
  sockets.length = 0;
  network.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it.each(["localhost", "127.0.0.2", "example.org"])("%s 即使带标记也不探测", async (hostname) => {
  vi.stubGlobal("location", new URL(`http://${hostname}/`));
  expect(nativeAvailable()).toBe(false);
  await client.authorize();
  expect(network).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
});
it("静态 W 在回环地址也直接进入网页且无探测", async () => {
  document.head.querySelector('meta[name="audiolens-native"]')!.remove();
  const host = mount(ModeHost);
  expect(host.findComponent(LiveConsole).exists()).toBe(false);
  expect(host.find('[data-testid="output-diagnostics"]').exists()).toBe(false);
  await host.get('[data-testid="open-live"]').trigger("click");
  await vi.waitFor(() => expect(host.findComponent(LiveConsole).exists()).toBe(true));
  expect(host.findComponent(NativeConsole).exists()).toBe(false);
  expect(network).not.toHaveBeenCalled();
});
it("N 仅在授权后查看，重查读取真实接口，失败保留上次快照，断开清空", async () => {
  const ui = mount(NativeConsole);
  const get = (id: string) => ui.get(`[data-testid="${id}"]`);
  await get("mode-native").trigger("click");
  expect(ui.find('[data-testid="native-diagnostics"]').exists()).toBe(false);
  await get("native-authorize").trigger("click");
  await flushPromises();
  const ids = ui.findAll('[data-testid="native-device"]').map((row) => row.text().match(/#[\da-f]{8}/)?.[0]);
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(3);
  expect(get("native-active-output").text()).toContain(ids[0]);
  expect(ui.html()).not.toContain("private-input");
  expect(ui.html()).not.toContain(initial.outputId);
  await get("native-diagnostics").trigger("click");
  const panel = get("output-diagnostics");
  expect(panel.attributes("data-surface")).toBe("N");
  expect(panel.get('[data-hop="endpoint"]').attributes("data-state")).toBe("unknown");
  expect(get("diagnostics-summary").text()).toContain("主动数字静音");
  network.mockRejectedValueOnce(Error("offline"));
  await get("diagnostics-recheck").trigger("click");
  await flushPromises();
  expect(panel.text()).toContain("等待新快照");
  sockets[0]!.event("applied", applied("other-window"));
  await flushPromises();
  expect(panel.text()).toContain("等待新快照");
  state = { ...state, callbacks: 456, emergency: true, sequence: 9, revision: 4, frame: "9007199254740996" };
  await get("diagnostics-recheck").trigger("click");
  await flushPromises();
  for (const path of ["/sessions/s1", "/devices", "/capabilities"]) {
    expect(calls(path)).toHaveLength(3);
    expect(calls(path).every(([, options]) => options.method === "GET")).toBe(true);
  }
  expect(calls("/commands")).toHaveLength(0);
  expect(calls("/emergency")).toHaveLength(0);
  expect(panel.text()).not.toContain("等待新快照");
  expect(panel.text()).toContain("回调次数 456");
  expect(get("diagnostics-summary").text()).toContain("紧急静音");
  await get("diagnostics-preview").trigger("click");
  expect(panel.html()).not.toContain(initial.outputId);
  expect(panel.get("pre").text()).not.toContain(ids[0]);
  await ui
    .findAll("button")
    .find((button) => button.text() === "断开控制")!
    .trigger("click");
  expect(ui.find('[data-testid="output-diagnostics"]').exists()).toBe(false);
});
it("原生静音快照要求摘要输出、空输入和正安全整数回调计数", () => {
  expect(validSnapshot(initial, "s1")).toBe(true);
  for (const [key, values] of Object.entries({
    outputId: [null, undefined, 3, "", "secret", "A".repeat(64), "0".repeat(65)],
    inputId: [undefined, "", "mic", false],
    callbacks: [null, undefined, "1", 0, -1, 1.5, NaN, Infinity, 2 ** 53],
  })) {
    for (const value of values) expect(validSnapshot({ ...initial, [key]: value }, "s1")).toBe(false);
  }
});
it("模式互斥、断开 N、保留 Studio；授权前不启动", async () => {
  const host = mount(ModeHost);
  const studio = host.get('[data-testid="open-live"]');
  await studio.trigger("click");
  await vi.waitFor(() => expect(host.find('[data-testid="mode-native"]').exists()).toBe(true));
  await host.get('[data-testid="mode-native"]').trigger("click");
  expect(network).not.toHaveBeenCalled();
  expect(host.text()).toContain("无可闻监听");
  await host.get('[data-testid="native-authorize"]').trigger("click");
  await flushPromises();
  expect(host.text()).toContain("本机扬声器");
  expect(host.text()).toContain(initial.frame);
  expect(host.text()).not.toContain(approval.token);
  expect(host.find('[data-testid="live-g10.0"]').exists()).toBe(true);
  await host.get('[data-testid="live-back"]').trigger("click");
  expect(sockets[0]!.close).toHaveBeenCalledOnce();
  expect(host.get('[data-testid="open-live"]').element).toBe(studio.element);
  await studio.trigger("click");
  await flushPromises();
  await host.get('[data-testid="mode-web"]').trigger("click");
  await vi.waitFor(() => expect(host.findComponent(LiveConsole).exists()).toBe(true));
  expect(host.findComponent(NativeConsole).exists()).toBe(false);
  await host.get('[data-testid="live-back"]').trigger("click");
  await flushPromises();
  await studio.trigger("click");
  await flushPromises();
  expect(host.findComponent(LiveConsole).exists()).toBe(false);
  expect(host.findComponent(NativeConsole).exists()).toBe(true);
});
it("核对码与审批请求一致，取消后忽略迟到批准", async () => {
  let approve!: (r: Response) => void;
  network.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        approve = resolve;
      }),
  );
  const ui = mount(NativeConsole);
  await ui.get('[data-testid="mode-native"]').trigger("click");
  await ui.get('[data-testid="native-authorize"]').trigger("click");
  const challenge = ui.get('[data-testid="native-challenge"]').text();
  expect(challenge).toMatch(/^[A-F0-9]{8}$/);
  expect(network.mock.calls[0]![1]).toMatchObject({
    method: "POST",
    body: JSON.stringify({ challenge }),
    headers: { "Content-Type": "application/json" },
  });
  ui.unmount();
  approve(reply(approval));
  await flushPromises();
  expect(network).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(0);
});
it("仅同源无缓存，200 使用实际回执和精确帧", async () => {
  await client.authorize();
  await client.edit({ bass: 3 });
  expect(command()).toEqual({
    version: 1,
    sessionId: "s1",
    epoch: 2,
    baseRevision: 3,
    requestId: expect.any(String),
    operation: "applyTransaction",
    args: { edits: [{ channelId: "main", param: "bass", value: 3 }] },
  });
  expect(client.snapshot.value).toMatchObject({ revision: 4, params: { bass: 2, bypass: 0 } });
  expect(client.appliedFrame.value).toBe("9007199254740994");
  for (const [url, options] of network.mock.calls) {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4173\/api\/live\/v1\//);
    expect(url).not.toContain(approval.token);
    expect(options).toMatchObject({ mode: "same-origin", cache: "no-store", redirect: "error" });
    expect(new Headers(options.headers).get("Authorization")).toBe(
      url.endsWith("/authorize") ? null : `Bearer ${approval.token}`,
    );
  }
});
it("202 等待应用，断线按序号续订，重复事件不回滚也不重发写入", async () => {
  vi.useFakeTimers();
  await client.authorize();
  const ws = sockets[0]!;
  ws.onopen!();
  expect(ws.url).toBe("ws://127.0.0.1:4173/api/live/v1/events");
  expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ token: approval.token, after: 7 }));
  network.mockResolvedValueOnce(reply({ status: "accepted" }, 202));
  await client.edit({ bass: 2 });
  expect(client.pending.value).toBe(command().requestId);
  expect(client.snapshot.value!.params.bass).toBe(0);
  await client.edit({ bass: 1 });
  ws.close();
  await vi.advanceTimersByTimeAsync(500);
  sockets[1]!.onopen!();
  expect(sockets[1]!.send).toHaveBeenCalledWith(JSON.stringify({ token: approval.token, after: 7 }));
  sockets[1]!.event("applied", applied(command().requestId));
  expect(client.pending.value).toBe("");
  sockets[1]!.event("snapshot", initial, 7, 3);
  expect(client.snapshot.value).toMatchObject({ revision: 4, sequence: 8, params: { bass: 2 } });
  sockets[1]!.close();
  await vi.advanceTimersByTimeAsync(500);
  sockets[2]!.onopen!();
  expect(sockets[2]!.send).toHaveBeenCalledWith(JSON.stringify({ token: approval.token, after: 8 }));
  expect(calls("/commands")).toHaveLength(1);
  expect(calls("/authorize")).toHaveLength(1);
});
it("引擎退出立即停止写入，旧会话被替换后清空权限，不依赖设备列表", async () => {
  await client.authorize();
  const ws = sockets[0]!;
  ws.onopen!();
  network.mockResolvedValueOnce(reply({ status: "accepted" }, 202));
  await client.edit({ bass: 2 });
  state = { ...state, state: "degraded", emergency: true, sequence: 8 };
  ws.event("error", { reasonCode: "DEVICE_LOST" }, 8, 3);
  expect(client.editable.value).toBe(false);
  expect(client.connected.value).toBe(false);
  expect(client.pending.value).toBe("");
  await flushPromises();
  expect(client.error.value).toBe("DEVICE_LOST");
  expect(calls("/devices")).toHaveLength(1);
  await client.edit({ bass: 3 });
  expect(calls("/commands")).toHaveLength(1);
  network.mockResolvedValueOnce(reply({ reasonCode: "PERMISSION_DENIED" }, 403));
  await client.refresh();
  expect(client.status.value).toBe("expired");
  expect(client.snapshot.value).toBeUndefined();
});
it("冲突、事件缺口及设备事件拉快照，不重试事务", async () => {
  await client.authorize();
  network.mockResolvedValueOnce(reply({ reasonCode: "REVISION_CONFLICT" }, 409));
  state = { ...state, revision: 4, sequence: 8 };
  await client.edit({ bass: 2 });
  await flushPromises();
  expect(client.error.value).toBe("REVISION_CONFLICT");
  expect(client.snapshot.value!.revision).toBe(4);
  state = { ...state, sequence: 11, revision: 6 };
  sockets[0]!.event("applied", applied("foreign"), 11);
  await flushPromises();
  expect(client.snapshot.value!.sequence).toBe(11);
  sockets[0]!.event("device", {}, 12, 6);
  await flushPromises();
  expect(calls("/sessions/s1")).toHaveLength(4);
  expect(calls("/commands")).toHaveLength(1);
});
it("其他窗口先提交，晚到的旧回执不能覆盖新快照", async () => {
  await client.authorize();
  let complete!: (value: Response) => void;
  network.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const sent = client.edit({ bass: 2 });
  sockets[0]!.event("applied", { ...applied("another"), effectiveValues: { bass: 1 } });
  expect(client.error.value).toBe("UNCONFIRMED");
  expect(client.snapshot.value?.params.bass).toBe(1);
  const next = { ...state, sequence: 10, revision: 5, frame: "9007199254740999", params: { ...state.params, bass: 5 } };
  sockets[0]!.event("snapshot", next, 10, 5);
  complete(reply(applied(command().requestId)));
  await sent;
  expect(client.snapshot.value).toEqual(next);
  expect(client.error.value).toBe("UNCONFIRMED");
});
it("事件已确认时忽略迟到的 HTTP 失败", async () => {
  await client.authorize();
  let fail!: (reason: Error) => void;
  network.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const sent = client.edit({ bass: 2 });
  sockets[0]!.event("applied", applied(command().requestId));
  fail(Error("network"));
  await sent;
  expect(client.error.value).toBe("");
  expect(client.pending.value).toBe("");
  expect(client.snapshot.value?.params.bass).toBe(2);
  expect(calls("/commands")).toHaveLength(1);
});
it("服务端拒绝令牌后停止轮询和重连", async () => {
  vi.useFakeTimers();
  await client.authorize();
  sockets[0]!.close();
  network.mockResolvedValueOnce(reply({ reasonCode: "PERMISSION_DENIED" }, 401));
  await client.refresh();
  await vi.advanceTimersByTimeAsync(5000);
  expect(client.status.value).toBe("expired");
  expect(sockets).toHaveLength(1);
  expect(calls("/sessions/s1")).toHaveLength(2);
  expect(calls("/disconnect")).toHaveLength(0);
});
it("重复关窗仅撤销一次，令牌只放请求头", async () => {
  await client.authorize();
  client.close();
  client.close();
  const revoke = calls("/disconnect");
  expect(revoke).toHaveLength(1);
  expect(revoke[0]![0]).not.toContain(approval.token);
  expect(revoke[0]![1]).toMatchObject({
    method: "POST",
    body: "{}",
    keepalive: true,
    mode: "same-origin",
    redirect: "error",
    headers: { Authorization: `Bearer ${approval.token}` },
  });
});
it("紧急静音独立于排队事务，开启后不能解除", async () => {
  await client.authorize();
  network.mockResolvedValueOnce(reply({}, 202));
  await client.edit({ bass: 2 });
  await client.emergency();
  expect(client.snapshot.value?.emergency).toBe(true);
  await client.emergency();
  expect(calls("/emergency")).toHaveLength(1);
  expect(calls("/emergency")[0]![1]).toMatchObject({ body: "{}", method: "POST" });
});
it("拒绝、过期及迟到事件不会恢复权限", async () => {
  vi.useFakeTimers();
  network.mockResolvedValueOnce(reply({ reasonCode: "PERMISSION_DENIED" }, 403));
  await client.authorize();
  expect(client.error.value).toBe("PERMISSION_DENIED");
  expect(sockets).toHaveLength(0);
  network.mockResolvedValueOnce(reply({ ...approval, expiresIn: 1 }));
  await client.authorize();
  await vi.advanceTimersByTimeAsync(1000);
  sockets[0]!.event("snapshot", state);
  await client.emergency();
  expect(client.status.value).toBe("expired");
  expect(client.snapshot.value).toBeUndefined();
  expect(calls("/emergency")).toHaveLength(0);
});
it("限制会话、帧、参数范围和授权，非法编辑整批拒绝", () => {
  expect(validSnapshot(state, "other")).toBe(false);
  expect(validSnapshot({ ...state, frame: "18446744073709551616" }, "s1")).toBe(false);
  expect(() => transaction(state, caps, { bass: 1, "input.gainDb": 14 }, "a")).toThrow("INVALID_PARAM");
  expect(() => transaction(state, { bass: { ...cap, authorization: "denied" } }, { bass: 1 }, "b")).toThrow(
    "UNSUPPORTED",
  );
});
