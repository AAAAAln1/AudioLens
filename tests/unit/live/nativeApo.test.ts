// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import {
  applyReceipt,
  groups,
  transaction,
  validApo,
  validSnapshot,
  type Capabilities,
  type NativeSnapshot,
} from "../../../src/app/live/nativeProtocol";
import { matchesRoute, validRoute, type NativeRoute } from "../../../src/app/live/nativeSources";
import type { ApoObservation, Receipt } from "../../../src/core/live/protocol";
import NativeApo from "../../../src/ui/live/NativeApo.vue";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import SystemSources from "../../../src/ui/live/SystemSources.vue";
import type { NativeDevice } from "../../../src/app/live/nativeSources";
import { nativeText as n } from "../../../src/ui/i18n/catalog/native";

enableAutoUnmount(afterEach);

const outputId = "b".repeat(64);
const inputId = "a".repeat(64);
const sessionId = "live";
const route: NativeRoute = { kind: "apo", outputId };

function observation(overrides: Partial<ApoObservation> = {}): ApoObservation {
  return {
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
  };
}
const notLoaded = () =>
  observation({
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
    actualProcessed: "0",
    leaseActive: false,
    sampleRate: 0,
    channels: 0,
  });
function snapshot(apo: ApoObservation = observation(), overrides: Partial<NativeSnapshot> = {}): NativeSnapshot {
  return {
    sessionId,
    epoch: 1,
    revision: 3,
    sequence: 7,
    state: "running",
    mode: "apo",
    recording: "off",
    channelId: "main",
    outputId,
    inputId: null,
    callbacks: 3,
    params: { "apo.eqOn": 1, "apo.eqGainDb": 6 },
    rate: 48000,
    periodFrames: 0,
    bufferFrames: 0,
    frame: "960",
    emergency: apo.emergencyLatched,
    apo,
    ...overrides,
  };
}
const cap = (min: number, max: number) => ({
  supported: true,
  backend: "apo",
  authorization: "not-required",
  range: [min, max],
  reasonCode: null,
});
const caps: Capabilities = { "apo.eqOn": cap(0, 1), "apo.eqGainDb": cap(-12, 12) };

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
}
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const lease = { token: "memory-only", sessionId, expiresIn: 60 };
let state: NativeSnapshot;
const network = vi.fn(async (url: string, options: RequestInit) => {
  const path = new URL(url, "http://127.0.0.1:4173").pathname.replace("/api/live/v1", "");
  switch (path) {
    case "/sources":
      return reply([
        {
          id: outputId,
          label: "有线耳机",
          kind: "audiooutput",
          roles: ["multimedia"],
          probe: { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } },
        },
      ]);
    case "/authorize":
      return reply(lease);
    case "/disconnect":
      return reply({ status: "disconnected" });
    case `/sessions/${sessionId}`:
      return reply(state);
    case "/devices":
      return reply([{ id: outputId, label: "有线耳机", kind: "audiooutput" }]);
    case "/capabilities":
      return reply(caps);
    case "/commands": {
      const command = JSON.parse(String(options.body));
      const receipt = applied(command);
      state = snapshot(observation({ actualVersion: 3, desiredVersion: 3, actualGainDb: receipt.apo.actualGainDb }), {
        revision: receipt.revision,
        params: { ...state.params, ...receipt.effectiveValues },
        frame: receipt.appliedFrame,
        sequence: 7,
      });
      return reply(receipt);
    }
    case "/emergency": {
      state = snapshot(observation({ actualMode: 2, desiredMode: 2, emergencyLatched: true, leaseActive: false }), {
        emergency: true,
        sequence: 8,
        revision: state.revision,
        params: { ...state.params },
        frame: state.frame,
      });
      return reply({});
    }
    case "/apo/clear-emergency": {
      const body = JSON.parse(String(options.body));
      if (body.confirm !== true) return reply({ reasonCode: "INVALID_PARAM" }, 400);
      state = snapshot(
        observation({ actualVersion: 3, desiredVersion: 3, actualMode: 1, desiredMode: 1, emergencyLatched: false }),
        {
          emergency: false,
          sequence: 9,
          frame: "1440",
          revision: state.revision,
          params: { ...state.params },
        },
      );
      return reply({
        status: "applied",
        cleared: true,
        emergency: false,
        epoch: state.epoch,
        revision: state.revision,
        appliedFrame: "1440",
      });
    }
    default:
      throw Error(`unexpected ${path}`);
  }
});
function applied(command: {
  requestId: string;
  epoch: number;
  baseRevision: number;
  args: { edits: { param: string; value: number }[] };
}) {
  const values = Object.fromEntries(command.args.edits.map((e) => [e.param, e.value]));
  return {
    status: "applied",
    requestId: command.requestId,
    epoch: command.epoch,
    revision: command.baseRevision + 1,
    appliedFrame: "1200",
    effectiveValues: values,
    apo: observation({ actualVersion: 3, desiredVersion: 3, actualGainDb: values["apo.eqGainDb"] ?? 6 }),
  };
}
const calls = (path: string) => network.mock.calls.filter(([url]) => url.endsWith(path));
function meta(tags: [string, string][]) {
  for (const [name, content] of tags) {
    const el = document.createElement("meta");
    el.name = name;
    el.content = content;
    document.head.append(el);
  }
}

let client: ReturnType<typeof nativeClient>;
beforeEach(() => {
  state = snapshot();
  client = nativeClient();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", network);
  meta([
    ["audiolens-native", "1"],
    ["audiolens-quick", "1"],
  ]);
});
afterEach(() => {
  client.close();
  document.head.querySelectorAll("meta").forEach((el) => el.remove());
  sockets.length = 0;
  network.mockClear();
  vi.unstubAllGlobals();
});

describe("APO 协议与客户端", () => {
  it("严格校验 APO 快照与观测，拒绝伪造接入与未生效状态", () => {
    const base = snapshot();
    expect(validSnapshot(base, sessionId)).toBe(true);
    expect(validApo(observation())).toBe(true);
    expect(validSnapshot(snapshot(notLoaded()), sessionId)).toBe(true);
    for (const bad of [
      { ...observation(), attached: true, generation: "0" },
      { ...observation(), attached: true, lockGeneration: 0 },
      { ...observation(), attached: true, reasonCode: "APO_NOT_LOADED" },
      { ...observation(), attached: false, reasonCode: "APO_IDLE", fault: true },
      { ...observation(), actualMode: 2, emergencyLatched: false },
      { ...observation(), actualMode: 0, emergencyLatched: true },
      { ...observation(), actualGainDb: 0.05 },
      { ...observation(), desiredMode: 3 },
      { ...observation(), extra: 1 },
    ])
      expect(validApo(bad), JSON.stringify(bad)).toBe(false);
    for (const patch of [
      { apo: undefined },
      { apo: { ...observation(), attached: false, reasonCode: "APO_FAULT", fault: false } },
      { params: { "apo.eqOn": 1 } },
      { params: { "apo.eqOn": 1, "apo.eqGainDb": 6, bass: 0 } },
      { levels: null },
      { periodFrames: 480 },
      { inputId: inputId },
      { playback: { version: 0 } },
      { apo: observation(), mode: "silence" as const, inputId: null },
    ])
      expect(validSnapshot({ ...base, ...patch } as NativeSnapshot, sessionId), JSON.stringify(patch)).toBe(false);
    expect(groups(base)).toEqual([]);
  });

  it("事务只携带 APO 参数，回执与观测必须有效，已确认值才更新快照", () => {
    const s = snapshot();
    const command = transaction(s, caps, { "apo.eqGainDb": 3 }, "req-1");
    expect(command).toMatchObject({
      operation: "applyTransaction",
      baseRevision: 3,
      args: { edits: [{ channelId: "main", param: "apo.eqGainDb", value: 3 }] },
    });
    expect(() => transaction(s, caps, { bass: 3 }, "req-x")).toThrow("UNSUPPORTED");
    expect(() => transaction(s, caps, { "apo.eqGainDb": 12.1 }, "req-y")).toThrow("INVALID_PARAM");
    const receipt: Receipt = {
      status: "applied",
      requestId: "req-1",
      epoch: 1,
      revision: 4,
      appliedFrame: "1200",
      effectiveValues: { "apo.eqGainDb": 3 },
      apo: observation({ actualVersion: 3, desiredVersion: 3, actualGainDb: 3 }),
    };
    const next = applyReceipt(s, receipt);
    expect(next.revision).toBe(4);
    expect(next.params).toEqual({ "apo.eqOn": 1, "apo.eqGainDb": 3 });
    expect(next.apo?.actualGainDb).toBe(3);
    expect(next.apo?.actualVersion).toBe(3);
    expect(applyReceipt(next, { ...receipt, revision: 3 })).toBe(next);
    expect(() =>
      applyReceipt(next, {
        ...receipt,
        revision: 5,
        requestId: "req-2",
        apo: observation({ attached: true, generation: "0" }),
      }),
    ).toThrow("REVISION_CONFLICT");
  });

  it("未接入时不可编辑；调参走真实事务回执，紧急静音只能显式确认解除", async () => {
    await client.authorize(route);
    const authBody = JSON.parse(String(calls("/authorize")[0]![1].body));
    expect(authBody.challenge).toMatch(/^[A-F0-9]{8}$/);
    expect(authBody.route).toEqual(route);
    expect(client.snapshot.value?.mode).toBe("apo");
    expect(client.editable.value).toBe(true);
    await client.edit({ "apo.eqOn": 1 });
    const sent = JSON.parse(String(calls("/commands")[0]![1].body));
    expect(sent.args.edits).toEqual([{ channelId: "main", param: "apo.eqOn", value: 1 }]);
    expect(client.snapshot.value?.revision).toBe(4);
    expect(client.lastReceipt.value?.apo?.actualVersion).toBe(3);

    await client.emergency();
    expect(client.snapshot.value?.emergency).toBe(true);
    expect(client.snapshot.value?.apo?.emergencyLatched).toBe(true);
    expect(client.editable.value).toBe(false);
    // 未确认或非确认参数都不会发送解除请求。
    expect(await client.clearApoMute(false)).toBe(false);
    expect(calls("/apo/clear-emergency")).toHaveLength(0);
    expect(await client.clearApoMute(true)).toBe(true);
    expect(JSON.parse(String(calls("/apo/clear-emergency")[0]![1].body))).toEqual({
      sessionId,
      confirm: true,
    });
    expect(client.snapshot.value?.emergency).toBe(false);
    expect(client.snapshot.value?.apo?.emergencyLatched).toBe(false);
    expect(client.editable.value).toBe(true);
  });

  it("组件未接入时不报告已生效，也不能提交调参或解除", async () => {
    state = snapshot(notLoaded(), { params: { "apo.eqOn": 0, "apo.eqGainDb": 0 }, frame: "0" });
    await client.authorize(route);
    expect(client.snapshot.value?.apo?.attached).toBe(false);
    expect(client.snapshot.value?.apo?.reasonCode).toBe("APO_NOT_LOADED");
    expect(client.editable.value).toBe(false);
    await client.edit({ "apo.eqOn": 1 });
    expect(calls("/commands")).toHaveLength(0);
    expect(await client.clearApoMute(true)).toBe(false);
    expect(calls("/apo/clear-emergency")).toHaveLength(0);
    expect(client.snapshot.value?.params["apo.eqOn"]).toBe(0);
  });
});

describe("APO 路由与界面", () => {
  it("路由仅绑定单一输出端点，拒绝输入/麦克风混入", () => {
    expect(validRoute(route)).toBe(true);
    expect(validRoute({ kind: "apo", outputId } as NativeRoute)).toBe(true);
    for (const bad of [
      { kind: "apo", outputId: "x" },
      { kind: "apo", outputId, inputId },
      { kind: "apo", outputId, micId: null },
      { kind: "apo", inputId, outputId },
    ])
      expect(validRoute(bad as unknown as NativeRoute), JSON.stringify(bad)).toBe(false);
    expect(matchesRoute(snapshot(), route)).toBe(true);
    expect(matchesRoute(snapshot(observation(), { outputId: "c".repeat(64) }), route)).toBe(false);
    expect(matchesRoute(snapshot(), { kind: "monitor", inputId, outputId } as NativeRoute)).toBe(false);
  });

  it("未接入时如实提示全局调音尚未接入/未生效，不渲染生效控件", async () => {
    const ui = mount(NativeApo, {
      props: {
        snapshot: snapshot(notLoaded(), { params: { "apo.eqOn": 0, "apo.eqGainDb": 0 } }),
        pending: false,
        disabled: true,
        muting: false,
        clearing: false,
        output: "有线耳机",
      },
    });
    const text = ui.text();
    expect(text).toContain(n.apo.notAttached);
    expect(text).toContain("电脑全局调音尚未接入/未生效");
    expect(text).toContain(n.apo.reason.APO_NOT_LOADED);
    expect(ui.find('[data-testid="apo-controls"]').exists()).toBe(false);
    expect(ui.find('[data-testid="apo-latched"]').exists()).toBe(false);
    expect(ui.find('[data-testid="apo-clear"]').exists()).toBe(false);
    expect(ui.get('[data-testid="apo-receipt"]').text()).toContain(n.apo.noReceipt);
  });

  it("已接入时显示实际生效值、回执与锁存；解除必须勾选确认后触发", async () => {
    const attached = snapshot();
    const ui = mount(NativeApo, {
      props: {
        snapshot: attached,
        pending: false,
        disabled: false,
        muting: false,
        clearing: false,
        output: "有线耳机",
      },
    });
    expect(ui.get('[data-testid="apo-state"]').text()).toBe(n.apo.attached);
    expect(ui.get('[data-testid="apo-actual"]').text()).toContain("峰值 EQ");
    expect(ui.get('[data-testid="apo-actual"]').text()).toContain("+6 dB");
    expect(ui.text()).toContain("48000 Hz");
    expect(ui.find('[data-testid="live-apo.eqGainDb"]').exists()).toBe(true);
    await ui.get('[data-testid="live-apo.eqGainDb"]').setValue("3");
    await ui.get('[data-testid="live-apo.eqGainDb"]').trigger("change");
    expect(ui.emitted("edit")?.at(-1)).toEqual([{ "apo.eqGainDb": 3 }]);

    const latchedObs = observation({
      actualVersion: 4,
      desiredVersion: 4,
      actualMode: 2,
      desiredMode: 2,
      emergencyLatched: true,
      leaseActive: false,
    });
    const latched = snapshot(latchedObs, { emergency: true });
    const receipt: Receipt = {
      status: "applied",
      requestId: "r",
      epoch: 1,
      revision: 4,
      appliedFrame: "96",
      effectiveValues: { "apo.eqGainDb": 6 },
      apo: latchedObs,
    };
    await ui.setProps({ snapshot: latched, disabled: true, receipt });
    expect(ui.find('[data-testid="apo-controls"]').exists()).toBe(false);
    expect(ui.get('[data-testid="apo-latched"]').text()).toContain(n.apo.latched);
    expect(ui.get('[data-testid="apo-receipt"]').text()).toContain("96");
    const clear = ui.get<HTMLButtonElement>('[data-testid="apo-clear"]');
    expect(clear.element.disabled).toBe(true);
    await clear.trigger("click");
    expect(ui.emitted("clear")).toBeUndefined();
    await ui.get('[data-testid="apo-clear-confirm"]').setValue(true);
    expect(clear.element.disabled).toBe(false);
    await clear.trigger("click");
    expect(ui.emitted("clear")).toHaveLength(1);
    await ui.setProps({ clearing: true });
    expect(ui.get('[data-testid="apo-clear"]').text()).toContain(n.apo.clearing);
  });

  it("系统来源中提供默认关闭的全局 APO 入口，点击后按当前输出发起审批路由", async () => {
    const devices: NativeDevice[] = [
      {
        id: outputId,
        kind: "audiooutput",
        label: "有线耳机",
        roles: ["multimedia"],
        probe: { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } },
      },
    ];
    const ui = mount(SystemSources, { props: { devices, busy: false, loading: false } });
    expect(ui.emitted("start")).toBeUndefined();
    expect(ui.get('[data-testid="apo-entry"]').text()).toContain("不安装任何组件");
    await ui.get('[data-testid="apo-start"]').trigger("click");
    expect(ui.emitted("start")).toEqual([[{ kind: "apo", outputId }]]);
  });

  it("N 控制台在快捷界面通过审批进入 APO 模式并如实显示未接入", async () => {
    state = snapshot(notLoaded(), { params: { "apo.eqOn": 0, "apo.eqGainDb": 0 }, frame: "0" });
    const ui = mount(NativeConsole);
    await flushPromises();
    expect(calls("/authorize")).toHaveLength(0);
    expect(ui.findComponent(NativeApo).exists()).toBe(false);
    await ui.get('[data-testid="apo-entry"] summary').trigger("click");
    await ui.get('[data-testid="apo-start"]').trigger("click");
    await flushPromises();
    const auth = JSON.parse(String(calls("/authorize")[0]![1].body));
    expect(auth.route).toEqual({ kind: "apo", outputId });
    expect(ui.find('[data-testid="native-apo"]').exists()).toBe(true);
    expect(ui.get('[data-testid="native-apo"]').text()).toContain(n.apo.notAttached);
    expect(ui.find('[data-testid="system-equalizer"]').exists()).toBe(false);
    expect(ui.find('[data-testid="system-sources"]').exists()).toBe(false);
  });
});
