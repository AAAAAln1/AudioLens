﻿﻿// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { propose } from "../../../src/app/live/assistant";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { applyReceipt, type Capabilities, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import type { Receipt } from "../../../src/core/live/protocol";
import type { LiveSession } from "../../../src/app/live/session";
import AgentChat from "../../../src/ui/components/AgentChat.vue";
import NativeAssistant from "../../../src/ui/live/NativeAssistant.vue";

const native = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../../src/app/live/nativeGate", () => ({
  nativeAvailable: native,
  quickAvailable: () => false,
}));

enableAutoUnmount(afterEach);
afterEach(() => {
  localStorage.clear();
  document.head.innerHTML = "";
  native.mockReturnValue(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const output = "aa".repeat(32);
const input = "cd".repeat(32);
const modelId = "custom:12345678-1234-abcd-1234-567890abcdef";
const profile = { id: modelId, name: "Test", modelId: "unit", url: "https://test.invalid/private" };
const capsOf = (): Capabilities => ({
  speech: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
  bass: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
  width: { supported: true, authorization: "granted", backend: "native", range: [0, 200], reasonCode: null },
  "input.gainDb": {
    supported: true,
    authorization: "granted",
    backend: "native",
    range: [-24, 24],
    reasonCode: null,
  },
});

function snapshot(extra: Partial<NativeSnapshot> = {}, params: Patch = {}): NativeSnapshot {
  return {
    sessionId: "computer",
    epoch: 2,
    revision: 5,
    sequence: 4,
    frame: "128",
    rate: 48000,
    state: "running",
    recording: "off",
    emergency: false,
    channelId: "main",
    mode: "loopback",
    outputId: output,
    inputId: input,
    callbacks: 2,
    periodFrames: 64,
    bufferFrames: 128,
    params: { ...defaults(), bass: -3, ...params },
    ...extra,
  };
}

function setup(
  options: {
    configured?: boolean;
    extra?: Partial<NativeSnapshot>;
    params?: Patch;
    levels?: NativeSnapshot["levels"];
    fetchImpl?: typeof fetch;
  } = {},
) {
  native.mockReturnValue(!!options.configured);
  document.head.innerHTML = options.configured ? '<meta name="audiolens-local-agent" content="1">' : "";
  const fetchSpy =
    options.fetchImpl ??
    (vi.fn(() => {
      throw Error("offline");
    }) as unknown as typeof fetch);
  vi.stubGlobal("fetch", fetchSpy);
  const client = nativeClient();
  const { snapshot: current, pending, caps, lastReceipt } = client;
  current.value = snapshot(options.extra ?? {}, options.params ?? {});
  caps.value = capsOf();
  const commands: Patch[] = [];
  async function edit(patch: Patch) {
    pending.value = `local-${commands.push(patch)}`;
  }
  const ui = mount(NativeAssistant, {
    props: { port: { ...client, edit }, output: "耳机", levels: options.levels ?? null },
  });
  const ask = async (text: string) => {
    const area = ui.get("textarea");
    await area.setValue(text);
    await area.trigger("keydown", { key: "Enter" });
  };
  const click = async (text: string) => {
    const button = ui.findAll("button").find((item) => item.text() === text);
    expect(button, ui.text()).toBeDefined();
    await button!.trigger("click");
    await flushPromises();
  };
  const hasButton = (text: string) => ui.findAll("button").some((item) => item.text() === text);
  async function ack(values: Patch, requestId = pending.value) {
    const s = current.value!;
    const receipt: Receipt = {
      status: "applied",
      requestId,
      epoch: s.epoch,
      revision: s.revision + 1,
      appliedFrame: "256",
      effectiveValues: values,
    };
    current.value = applyReceipt(s, receipt);
    lastReceipt.value = receipt;
    pending.value = "";
    await nextTick();
  }
  return { ui, ask, click, hasButton, ack, commands, snapshot: current, pending, caps, fetchSpy };
}

function webSession(params: Patch, history: unknown[] = []) {
  return {
    current: {},
    selected: 0,
    rate: 48000,
    params: { ...defaults(), ...params },
    history,
    sources: [],
  } as unknown as LiveSession;
}

describe("网页实时规则增量", () => {
  it("歌声靠前一点，低音别动只改人声，低音保护从句不当作否定", () => {
    expect(propose("歌声靠前一点，低音别动", webSession({ speech: 0, bass: -3 }))).toEqual({ speech: 4 });
    expect(propose("低音别动，人声靠后一点", webSession({ speech: 0, bass: -3 }))).toEqual({ speech: -4 });
    expect(() => propose("低音别动", webSession({ speech: 0 }))).toThrow();
    expect(() => propose("不要调人声", webSession({ speech: 0 }))).toThrow();
  });

  it("连续再轻一半从原始增量计算，收窄后再减半回到中间值", () => {
    const chain = [
      { index: 0, before: { speech: 2 }, after: { speech: 6 }, frame: "1", source: "本地规则" },
      { index: 0, before: { speech: 6 }, after: { speech: 4 }, frame: "2", source: "本地规则" },
    ];
    expect(propose("再轻一半", webSession({ speech: 4 }, chain))).toEqual({ speech: 3 });
    const next = [...chain, { index: 0, before: { speech: 4 }, after: { speech: 3 }, frame: "3", source: "本地规则" }];
    expect(propose("再轻一半", webSession({ speech: 3 }, next))).toEqual({ speech: 2.5 });
    const narrowed = [{ index: 0, before: { width: 100 }, after: { width: 90 }, frame: "1", source: "本地规则" }];
    expect(propose("再轻一半", webSession({ width: 90 }, narrowed))).toEqual({ width: 95 });
  });
});

describe("本机实时助手边界", () => {
  it("试听、保留后过期会拒绝继续保留", async () => {
    vi.useFakeTimers();
    const { ui, ask, click, ack, commands, hasButton, snapshot } = setup();
    const initialSpeech = snapshot.value!.params.speech;
    await ask("歌声靠前一点，低音别动");
    await click("试听");
    await ack({ speech: 4 });
    expect(hasButton("保留当前")).toBe(true);
    expect(ui.text()).toContain("试听中");
    await vi.advanceTimersByTimeAsync(60001);
    await nextTick();
    expect(hasButton("保留当前")).toBe(false);
    expect(hasButton("还原")).toBe(false);
    expect(ui.text()).toContain("过期");
    // 过期不是只清卡片：必须发出一笔有回执的还原写回调前值。
    expect(commands).toEqual([{ speech: 4 }, { speech: initialSpeech }]);
    await ask("保留当前");
    expect(commands).toEqual([{ speech: 4 }, { speech: initialSpeech }]);
  });

  it("手动静音与断连都会令试听中的旧建议失效", async () => {
    const { ui, ask, click, ack, snapshot: current, hasButton } = setup();
    await ask("歌声靠前");
    await click("试听");
    await ack({ speech: 4 });
    current.value = {
      ...current.value!,
      params: { ...current.value!.params, mute: 1 },
    };
    await nextTick();
    expect(ui.text()).toContain("已失效");
    expect(hasButton("保留当前")).toBe(false);

    current.value = snapshot();
    await nextTick();
    await ask("人声靠前");
    await click("试听");
    await ack({ speech: 4 });
    expect(hasButton("保留当前")).toBe(true);
    current.value = undefined;
    await nextTick();
    expect(ui.text()).toContain("已失效");
    expect(hasButton("保留当前")).toBe(false);
  });

  it("未配置在线模型时如实标注，固定短句走待确认预览而非直接改参", async () => {
    const levels: NativeSnapshot["levels"] = [
      [0.1, 0.2, 0.3, 0.4],
      [0.1, 0.1, 0.2, 0.2],
      [0.1, 0.1, 0.2, 0.2],
    ];
    const { ui, ask, commands, fetchSpy, hasButton } = setup({ levels });
    expect(ui.getComponent(AgentChat).text()).toContain("在线模型未配置");
    expect(ui.text()).toContain("在线模型未配置 · 仅预览不发送");
    await ask("提高输入增益");
    expect(ui.text()).toContain("待确认，未发送");
    expect(ui.text()).not.toContain("不能开麦");
    expect(hasButton("同意本次外发并请求建议")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
  });
});

describe("已配置本机在线模型", () => {
  const levels: NativeSnapshot["levels"] = [
    [0.1, 0.2, 0.3, 0.4],
    [0.1, 0.1, 0.2, 0.2],
    [0.1, 0.1, 0.2, 0.2],
  ];
  const reply = (content = '{"param":"input.gainDb","deltaDb":1}') =>
    Response.json({ model: modelId, choices: [{ message: { content } }] });

  it("预览后才外发，只发送所选短句与 rmsDb，建议经试听回执后才保留", async () => {
    const net = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [profile] }))
      .mockResolvedValueOnce(reply());
    const { ui, click, ack, commands, fetchSpy, snapshot } = setup({ configured: true, levels, fetchImpl: net });
    expect(ui.getComponent(AgentChat).text()).toContain("本机在线模型已配置");
    await click("生成待确认预览");
    expect(ui.text()).toContain("text = 提高输入增益");
    expect(ui.text()).toContain("rmsDb = -16 dBFS");
    expect(net).not.toHaveBeenCalled();
    expect(commands).toEqual([]);

    await click("读取本机模型列表");
    expect(net).toHaveBeenCalledTimes(1);
    expect(net.mock.calls[0]![0]).toBe("/api/agent/models");
    expect(ui.find('select[aria-label="在线模型"]').exists()).toBe(true);
    await click("同意本次外发并请求建议");
    expect(net).toHaveBeenCalledTimes(2);
    const [url, init] = net.mock.calls[1]!;
    expect(url).toBe("/api/agent");
    expect(init).toMatchObject({ credentials: "omit", mode: "same-origin", redirect: "error" });
    const body = String(init!.body);
    const userContent = JSON.parse(body).messages[1].content as string;
    // 首行是只含 text 与 rmsDb 的 JSON；提示约束附在其后（上游可能丢弃 system 消息）。
    const payload = JSON.parse(userContent.split("\n")[0]!);
    expect(payload).toEqual({ text: "提高输入增益", rmsDb: -16 });
    expect(userContent).toContain("只输出一个 JSON 对象");
    expect(body).not.toContain("耳机");
    expect(body).not.toContain(output);
    expect(body).not.toContain(input);
    expect(body).not.toContain("private");
    expect(commands).toEqual([]);
    expect(snapshot.value!.params["input.gainDb"]).toBe(0);
    expect(ui.text()).toContain("输入增益 0 → 1 dB");
    await click("试听");
    expect(commands).toEqual([{ "input.gainDb": 1 }]);
    await ack({ "input.gainDb": 1 });
    await click("保留当前");
    expect(commands).toEqual([{ "input.gainDb": 1 }]);
    expect(snapshot.value!.params["input.gainDb"]).toBe(1);
    expect(fetchSpy).toBe(net);
  });

  it("L05 聊天预览拒绝零外发，单次批准只请求一次，两个候选等待本机试听", async () => {
    const plan = {
      mode: "tools",
      steps: [
        {
          tool: "propose_live",
          args: {
            variants: [
              { param: "speech", deltaDb: 1 },
              { param: "speech", deltaDb: 2 },
            ],
          },
        },
      ],
    };
    const net = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [profile] }))
      .mockResolvedValueOnce(reply(JSON.stringify({ reply: "建议先听轻微提升", plan })));
    const { ui, click, commands, hasButton } = setup({ configured: true, levels, fetchImpl: net });
    await ui.get('select[aria-label="在线建议短句"]').setValue("让人声更突出");
    await click("预览在线聊天内容");
    await ui.get('[data-testid="online-preview"] button:last-child').trigger("click");
    expect(net).not.toHaveBeenCalled();
    await click("读取本机模型列表");
    await click("预览在线聊天内容");
    const button = ui.get('[data-testid="online-preview"] .lv-primary');
    await Promise.all([button.trigger("click"), button.trigger("click")]);
    await flushPromises();
    expect(net).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(net.mock.calls[1]![1]!.body));
    expect(body.stream).toBe(true);
    expect(JSON.parse(body.messages[1].content.split("\n")[0])).toEqual({ text: "让人声更突出", rmsDb: -16 });
    expect(body.messages[1].content).toContain("propose_live");
    expect(JSON.stringify(body)).not.toContain(output);
    expect(ui.text()).toContain("完整回复");
    expect(hasButton("试听 2")).toBe(true);
    expect(commands).toEqual([]);
    await click("试听 2");
    expect(commands).toEqual([{ speech: 2 }]);
  });

  it("在线请求失败或超时只提示且不改参数，等待期间状态变化会丢弃迟到建议", async () => {
    const net = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [profile] }))
      .mockRejectedValueOnce(Error("offline"));
    const failed = setup({ configured: true, levels, fetchImpl: net });
    await failed.click("读取本机模型列表");
    await failed.click("生成待确认预览");
    await failed.click("同意本次外发并请求建议");
    expect(failed.ui.text()).toContain("失败或超时");
    expect(failed.commands).toEqual([]);
    expect(failed.snapshot.value!.params["input.gainDb"]).toBe(0);

    let resolve!: (response: Response) => void;
    const slow = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [profile] }))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((done) => {
            resolve = done;
          }),
      );
    const late = setup({ configured: true, levels, fetchImpl: slow });
    await late.click("读取本机模型列表");
    await late.click("生成待确认预览");
    await late.click("同意本次外发并请求建议");
    expect(late.ui.text()).toContain("正在等待本机在线模型");
    late.snapshot.value = { ...late.snapshot.value!, outputId: "bb".repeat(32) };
    await nextTick();
    expect(late.ui.text()).toContain("在线建议已丢弃");
    resolve(reply());
    await flushPromises();
    expect(late.commands).toEqual([]);
    expect(late.hasButton("试听")).toBe(false);
  });
});
