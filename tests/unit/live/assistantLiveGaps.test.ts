// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { propose } from "../../../src/app/live/assistant";
import { liveTargetLabel, parseNativeIntent } from "../../../src/core/live/assistantRules";
import { bookKey, openBook, sound } from "../../../src/core/live/nativePresetBook";
import { previewModel } from "../../../src/app/live/model";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { applyReceipt, type Capabilities, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import type { Receipt } from "../../../src/core/live/protocol";
import type { LiveSession } from "../../../src/app/live/session";
import AgentChat from "../../../src/ui/components/AgentChat.vue";
import NativeAssistant from "../../../src/ui/live/NativeAssistant.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const output = "aa".repeat(32);
const input = "cd".repeat(32);
const capsOf = (): Capabilities => ({
  speech: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
  bass: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
  width: { supported: true, authorization: "granted", backend: "native", range: [0, 200], reasonCode: null },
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
    extra?: Partial<NativeSnapshot> & Record<string, unknown>;
    params?: Patch;
    levels?: NativeSnapshot["levels"];
    caps?: Capabilities;
  } = {},
) {
  const fetchSpy = vi.fn(() => {
    throw Error("offline");
  });
  vi.stubGlobal("fetch", fetchSpy);
  const client = nativeClient();
  const { snapshot: current, pending, caps, lastReceipt } = client;
  current.value = snapshot(options.extra ?? {}, options.params ?? {});
  caps.value = options.caps ?? capsOf();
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
  return { ui, ask, click, hasButton, ack, commands, snapshot: current, pending, caps, lastReceipt, fetchSpy };
}

describe("对象标签与历史隔离", () => {
  it("区分电脑声音、指定应用与设备，不写成 Studio 文件对象", async () => {
    expect(liveTargetLabel({ mode: "loopback" }, "耳机")).toBe("正在调 · 电脑声音 · 耳机");
    expect(liveTargetLabel({ mode: "loopback", applicationName: "QQ 音乐" }, "耳机")).toBe(
      "正在调 · 指定应用「QQ 音乐」 · 耳机",
    );
    expect(liveTargetLabel({ mode: "loopback", applicationId: "app-1" }, "耳机")).toBe("正在调 · 指定应用 · 耳机");
    expect(liveTargetLabel({ mode: "monitor" }, "耳机")).toBe("正在调 · 设备 · 耳机");
    const { ui, ask } = setup({ extra: { applicationName: "QQ 音乐" } as Partial<NativeSnapshot> });
    expect(ui.getComponent(AgentChat).text()).toContain("正在调 · 指定应用「QQ 音乐」 · 耳机");
    await ask("歌声靠前一点");
    expect(ui.text()).toContain("正在调 · 指定应用「QQ 音乐」 · 耳机");
  });

  it("实时对话历史只保存在本地助手里，不触碰工作室接口", async () => {
    const { ui, ask, click, ack, commands } = setup();
    await ask("人声更清晰");
    await click("试听");
    await ack({ speech: 4 });
    await click("保留当前");
    await ask("怎么没区别");
    expect(ui.find('ol[aria-label="实时助手历史"]').exists()).toBe(true);
    expect(ui.get('ol[aria-label="实时助手历史"]').text()).toContain("人声更清晰");
    expect(ui.getComponent(AgentChat).text()).toContain("正在调 · 电脑声音 · 耳机");
    expect(commands).toEqual([{ speech: 4 }]);
    expect(ui.getComponent(AgentChat).props("applyParams").toString()).toContain("unavailable");
  });
});

describe("多轮自然语言改参", () => {
  it("歌声靠前一点，低音别动只改人声；再轻一半只减半上次增加量", async () => {
    const { ask, click, ack, commands, snapshot, hasButton } = setup();
    await ask("歌声靠前一点，低音别动。");
    expect(commands).toEqual([]);
    expect(hasButton("试听")).toBe(true);
    await click("试听");
    expect(commands).toEqual([{ speech: 4 }]);
    await ack({ speech: 4 });
    await click("保留当前");
    expect(snapshot.value!.params.bass).toBe(-3);
    await ask("再轻一半。");
    await click("试听");
    expect(commands.at(-1)).toEqual({ speech: 2 });
    await ack({ speech: 2 });
    await click("保留当前");
    await ask("再轻一半");
    await click("试听");
    expect(commands.at(-1)).toEqual({ speech: 1 });
    await ack({ speech: 1 });
    await click("保留当前");
    expect(snapshot.value!.params.bass).toBe(-3);
    expect(commands).toEqual([{ speech: 4 }, { speech: 2 }, { speech: 1 }]);
  });

  it("有点空，空间感收一点只改空间宽度；未支持时说明限制且不假装执行", async () => {
    const { ask, click, ack, commands, snapshot, hasButton, ui, caps } = setup();
    await ask("有点空，空间感收一点");
    await click("试听");
    expect(commands).toEqual([{ width: 90 }]);
    await ack({ width: 90 });
    await click("保留当前");
    expect(snapshot.value!.params.width).toBe(90);
    expect(snapshot.value!.params.speech).toBe(0);
    await ask("撤销刚才那步");
    await ack({ width: 100 });
    expect(snapshot.value!.params.width).toBe(100);
    expect(commands).toEqual([{ width: 90 }, { width: 100 }]);

    await ask("空间感调一下");
    expect(ui.text()).toContain("更宽还是收一点");
    expect(hasButton("试听")).toBe(false);

    caps.value = { speech: caps.value.speech! };
    await ask("有点空，空间感收一点");
    expect(ui.text()).toContain("不支持调节空间宽度");
    expect(hasButton("试听")).toBe(false);
    expect(commands).toHaveLength(2);
  });

  it("空间感宽一点增加宽度，含混方向先问", async () => {
    const { ask, click, ack, commands, snapshot, hasButton, ui } = setup();
    await ask("空间感宽一点");
    await click("试听");
    expect(commands).toEqual([{ width: 110 }]);
    await ack({ width: 110 });
    await click("保留当前");
    expect(snapshot.value!.params.width).toBe(110);
    await ask("空间感调一下");
    expect(ui.text()).toContain("更宽还是收一点");
    expect(hasButton("试听")).toBe(false);
  });

  it("多项调整合并成一次预览与一步撤销，试听不写历史", async () => {
    const { ask, click, ack, commands, snapshot, hasButton } = setup();
    await ask("歌声靠前一点，空间感收一点");
    await click("试听");
    expect(commands).toEqual([{ speech: 4, width: 90 }]);
    await ack({ speech: 4, width: 90 });
    await click("保留当前");
    await ask("撤销刚才那步");
    await ack({ speech: 0, width: 100 });
    expect(commands).toEqual([
      { speech: 4, width: 90 },
      { speech: 0, width: 100 },
    ]);
    expect(snapshot.value!.params.speech).toBe(0);
    expect(snapshot.value!.params.width).toBe(100);

    await ask("人声更清晰");
    await click("试听");
    await ack({ speech: 4 });
    expect(hasButton("保留当前")).toBe(true);
    await click("还原");
    await ack({ speech: 0 });
    await ask("撤销");
    expect(commands).toHaveLength(4);
    expect(commands.at(-1)).toEqual({ speech: 0 });
    expect(hasButton("试听")).toBe(false);
  });
});

describe("试听、保留与失效", () => {
  it("试听期间切换对象（模式/输入）立即失效并拒绝迟到回执", async () => {
    const { ask, click, ack, commands, snapshot, ui, hasButton, pending } = setup();
    await ask("歌声靠前");
    await click("试听");
    const id = pending.value;
    snapshot.value = { ...snapshot.value!, mode: "monitor" };
    await nextTick();
    expect(ui.text()).toContain("已失效");
    expect(hasButton("保留当前")).toBe(false);
    await ack({ speech: 4 }, id);
    expect(hasButton("保留当前")).toBe(false);
    expect(commands).toHaveLength(1);
  });

  it("过期回复不能补写试听或历史", async () => {
    vi.useFakeTimers();
    const { ask, click, ack, commands, ui, hasButton, pending } = setup();
    await ask("歌声靠前");
    await click("试听");
    const id = pending.value;
    await vi.advanceTimersByTimeAsync(60001);
    expect(ui.text()).toContain("已过期");
    await ack({ speech: 4 }, id);
    expect(hasButton("保留当前")).toBe(false);
    await ask("撤销");
    expect(commands).toHaveLength(1);
  });

  it("手调与紧急静音使试听中的建议失效", async () => {
    const { ask, click, ack, commands, snapshot, ui, hasButton } = setup();
    await ask("人声靠前");
    await click("试听");
    await ack({ speech: 4 });
    snapshot.value = {
      ...snapshot.value!,
      revision: snapshot.value!.revision + 1,
      params: { ...snapshot.value!.params, speech: 1 },
    };
    await nextTick();
    expect(ui.text()).toContain("已失效");
    expect(hasButton("保留当前")).toBe(false);
    expect(commands).toHaveLength(1);

    await ask("歌声靠前");
    await click("试听");
    await ack({ speech: 5 });
    snapshot.value = { ...snapshot.value!, emergency: true };
    await nextTick();
    expect(ui.text()).toContain("失效");
    expect(hasButton("保留当前")).toBe(false);

    await ask("歌声靠前");
    expect(hasButton("试听")).toBe(false);
  });
});

describe("另存为个人音效", () => {
  const key = bookKey(output, "main");
  it("给出名称与适用设备，确认后另存且不覆盖同名副本与内置版", async () => {
    const { ask, click, ui, commands, snapshot, hasButton } = setup();
    await ask("保存成晚上听歌");
    expect(ui.text()).toContain("晚上听歌");
    expect(ui.text()).toContain("耳机");
    expect(ui.text()).toContain("确认");
    expect(openBook(localStorage, key).initial.saved).toHaveLength(0);
    expect(hasButton("确认另存")).toBe(true);
    await click("确认另存");
    const book = openBook(localStorage, key).initial;
    expect(book.saved).toHaveLength(1);
    expect(book.saved[0]!.name).toBe("晚上听歌");
    expect(book.saved[0]!.values).toEqual(sound(snapshot.value!.params));
    expect(commands).toEqual([]);

    await ask("保存成晚上听歌");
    expect(ui.text()).toMatch(/名称已存在|不能覆盖/);
    expect(hasButton("确认另存")).toBe(false);
    expect(openBook(localStorage, key).initial.saved).toHaveLength(1);

    await ask("保存成深夜");
    expect(ui.text()).toContain("内置");
    expect(hasButton("确认另存")).toBe(false);
    expect(openBook(localStorage, key).initial.saved).toHaveLength(1);
  });

  it("确认前更换设备或手动改动会使另存建议失效", async () => {
    const { ask, snapshot, ui, hasButton, commands } = setup();
    await ask("保存成晚上看剧");
    expect(hasButton("确认另存")).toBe(true);
    snapshot.value = { ...snapshot.value!, outputId: "bb".repeat(32) };
    await nextTick();
    expect(ui.text()).toContain("失效");
    expect(hasButton("确认另存")).toBe(false);
    expect(openBook(localStorage, key).initial.saved).toHaveLength(0);

    const second = setup();
    await second.ask("保存成周末");
    expect(second.hasButton("确认另存")).toBe(true);
    second.snapshot.value = {
      ...second.snapshot.value!,
      revision: second.snapshot.value!.revision + 1,
      params: { ...second.snapshot.value!.params, speech: 2 },
    };
    await nextTick();
    expect(second.ui.text()).toContain("失效");
    expect(second.hasButton("确认另存")).toBe(false);
    expect(openBook(localStorage, key).initial.saved).toHaveLength(0);
    expect(commands).toEqual([]);
  });
});

describe("只读诊断与在线预览", () => {
  it("怎么没区别：只读检查增强、静音、设备、信号与路径，不写入也不发请求", async () => {
    const bypassed = setup({ params: { bypass: 1 } });
    await bypassed.ask("怎么没区别");
    expect(bypassed.ui.text()).toContain("原声");
    expect(bypassed.ui.text()).toContain("增强已关闭");
    expect(bypassed.commands).toEqual([]);
    expect(bypassed.fetchSpy).not.toHaveBeenCalled();

    const muted = setup({ extra: { emergency: true } as Partial<NativeSnapshot> });
    await muted.ask("怎么没声音");
    expect(muted.ui.text()).toContain("紧急静音已开启");
    expect(muted.commands).toEqual([]);

    const unknown = setup();
    await unknown.ask("怎么没区别");
    expect(unknown.ui.text()).toContain("无最新输入读数");
    expect(unknown.ui.text()).toContain("未确认");
    expect(unknown.ui.text()).toContain("不会自动改系统路由");
    expect(unknown.commands).toEqual([]);

    const levels: NativeSnapshot["levels"] = [
      [0.1, 0.1, 0.5, 0.5],
      [0.1, 0.1, 0.5, 0.5],
      [0.1, 0.1, 0.5, 0.5],
    ];
    const live = setup({ levels });
    await live.ask("怎么没声音");
    expect(live.ui.text()).toContain("已检测到电脑输入信号");
    expect(live.ui.text()).toContain("未确认");
    expect(live.commands).toEqual([]);
  });

  it("在线建议只生成待确认预览文本并声明拟发送字段，不发网络请求", async () => {
    const levels: NativeSnapshot["levels"] = [
      [0.1, 0.2, 0.3, 0.4],
      [0.2, 0.2, 0.4, 0.5],
      [0.1, 0.1, 0.2, 0.2],
    ];
    const s = snapshot({}, {});
    const preview = previewModel("提高输入增益", s, levels);
    expect(preview.fields).toEqual({ text: "提高输入增益", rmsDb: -16 });
    expect(preview.param).toBe("input.gainDb");
    expect(preview.summary).toContain("待确认");
    expect(preview.summary).toContain("text = 提高输入增益");
    expect(preview.summary).toContain("rmsDb = -16 dBFS");
    expect(preview.notice).toContain("不发起网络请求");
    expect(preview.notice).toContain("不使用凭据");
    expect(() => previewModel("C:\\private.wav", s, levels)).toThrow();
    expect(() =>
      previewModel("提高输入增益", s, [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ]),
    ).toThrow();

    const { ui, click, ask, commands, fetchSpy, hasButton } = setup({ levels });
    await click("生成待确认预览");
    expect(ui.text()).toContain("text = 提高输入增益");
    expect(ui.text()).toContain("rmsDb = -16 dBFS");
    expect(ui.text()).toContain("未发送");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(hasButton("确认发送")).toBe(false);
    await ask("提高输入增益");
    expect(ui.text()).toContain("待确认，未发送");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
  });

  it("助手拒绝开麦、录音、接管设备、改系统路由与解除紧急静音", async () => {
    const { ask, commands, ui, hasButton } = setup();
    for (const text of ["打开麦克风", "开始录音", "切换设备", "改系统路由", "调高系统音量", "解除紧急静音"]) {
      await ask(text);
      expect(ui.text()).toMatch(/不能开麦|不会解除/);
      expect(hasButton("试听")).toBe(false);
    }
    expect(commands).toEqual([]);
  });
});

describe("工作室与实时共用的本地规则", () => {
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
  it("网页实时规则识别空间感收放，且撤销刚才那步可用", () => {
    expect(propose("有点空，空间感收一点", webSession({ width: 100 }))).toEqual({ width: 90 });
    expect(propose("空间感宽一点", webSession({ width: 100 }))).toEqual({ width: 110 });
    expect(() => propose("空间感调一下", webSession({ width: 100 }))).toThrow();
    expect(
      propose("撤销刚才那步", webSession({ speech: 4 }, [{ index: 0, before: { speech: 2 }, after: { speech: 4 } }])),
    ).toEqual({ speech: 2 });
    expect(
      propose("再轻一半", webSession({ speech: 4 }, [{ index: 0, before: { speech: 2 }, after: { speech: 4 } }])),
    ).toEqual({ speech: 3 });
  });

  it("规则解析不把低音别动误当作调整方向", () => {
    expect(parseNativeIntent("歌声靠前一点，低音别动")).toEqual({ kind: "tone", speech: 1 });
    expect(parseNativeIntent("有点空，空间感收一点")).toEqual({ kind: "tone", width: -1 });
    expect(parseNativeIntent("怎么没区别")).toEqual({ kind: "diagnose" });
    expect(parseNativeIntent("撤销刚才那步")).toEqual({ kind: "undo" });
    expect(parseNativeIntent("保存成晚上听歌")).toEqual({ kind: "save", name: "晚上听歌" });
    expect(parseNativeIntent("这套挺好，留着晚上看剧")).toEqual({ kind: "save", name: "晚上看剧" });
  });
});
