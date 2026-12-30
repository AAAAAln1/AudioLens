// @vitest-environment jsdom
/** L01/L02/L04 原生助手端到端：两套候选、切换、数值锁定、减半链与过期还原。 */
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { effectScope, nextTick } from "vue";
import { useNativeTuning, tuningKey } from "../../../src/app/live/nativeTuning";
import { nativeConsoleSession } from "../../../src/app/live/nativeConsoleSession";
import { parseLiveChat } from "../../../src/app/live/nativeChat";
import { afterEach, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { applyReceipt } from "../../../src/app/live/nativeProtocol";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import type { Receipt } from "../../../src/core/live/protocol";
import { resetLiveTemporary } from "../../../src/core/live/liveOwnership";
import NativeAssistant from "../../../src/ui/live/NativeAssistant.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  vi.restoreAllMocks();
  resetLiveTemporary();
});

function setup() {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("offline");
    }),
  );
  const client = nativeClient();
  const { snapshot, pending, caps, lastReceipt } = client;
  snapshot.value = {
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
    outputId: "ab".repeat(32),
    inputId: "cd".repeat(32),
    callbacks: 2,
    periodFrames: 64,
    bufferFrames: 128,
    params: { ...defaults(), speech: 2, bass: 0, treble: 0, width: 100 },
  };
  caps.value = {
    speech: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
    treble: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
    width: { supported: true, authorization: "granted", backend: "native", range: [0, 200], reasonCode: null },
  };
  const commands: Patch[] = [];
  async function edit(patch: Patch) {
    pending.value = `local-${commands.push(patch)}`;
  }
  client.status.value = "authorized";
  snapshot.value = { ...snapshot.value, micId: null, outputSuppressed: false };
  const scope = effectScope();
  const { tuning, session } = scope.run(() => ({
    tuning: useNativeTuning(client),
    session: nativeConsoleSession({ ...client, edit }, false),
  }))!;
  const ui = mount(NativeAssistant, {
    props: { port: session.assistantPort, output: "耳机", levels: null, flushTuning: tuning.flushConfirmed },
  });
  const ask = async (text: string) => {
    const input = ui.get("textarea");
    await input.setValue(text);
    await input.trigger("keydown", { key: "Enter" });
    await nextTick();
  };
  const button = (text: string) => ui.findAll("button").find((entry) => entry.text() === text);
  const click = async (text: string) => {
    const found = button(text);
    expect(found, ui.text()).toBeDefined();
    await found!.trigger("click");
    await nextTick();
  };
  async function ack(override: Patch = {}) {
    const sent = commands.at(-1)!;
    const s = snapshot.value!;
    const effective: Patch = { ...sent, ...override };
    const receipt: Receipt = {
      status: "applied",
      requestId: pending.value,
      epoch: s.epoch,
      revision: s.revision + 1,
      appliedFrame: "256",
      effectiveValues: effective,
    };
    snapshot.value = applyReceipt(s, receipt);
    lastReceipt.value = receipt;
    pending.value = "";
    await nextTick();
  }
  return { ui, ask, click, button, ack, commands, snapshot, pending, session, scope, lastReceipt };
}

it("想耐听一点：零写入给出两套同基线候选，点击分别试听并只保留一次", async () => {
  const { ui, ask, click, button, ack, commands, snapshot } = setup();
  await ask("想耐听一点");
  expect(commands).toEqual([]);
  expect(ui.text()).toContain("方案 1：轻微收一点高频");
  expect(ui.text()).toContain("方案 2：更柔一点的高频");
  expect(button("试听 1")).toBeDefined();
  expect(button("试听 2")).toBeDefined();
  expect(snapshot.value!.params.treble).toBe(0);
  // 第一套不自动抢占：必须点击。
  const deck = ui.get(".native-trial").element;
  expect(deck.getAttribute("data-trial")).toBe("draft");
  const historyLength = ui.findAll(".agent-messages__item").length;
  await click("试听 1");
  expect(commands).toEqual([{ treble: -1.5 }]);
  expect(ui.get(".native-trial").element).toBe(deck);
  expect(ui.get(".native-trial").attributes("aria-busy")).toBe("true");
  expect(deck.getAttribute("data-trial")).toBe("waiting");
  expect(ui.get(".native-trial .agent-stage").text()).toContain("等待本机");
  expect(ui.get('.native-trial__options [aria-busy="true"]').text()).toContain("方案 1");
  expect(ui.find('.native-trial__options [aria-pressed="true"]').exists()).toBe(false);
  expect(ui.find('[data-testid="live-keep"]').exists()).toBe(false);
  await ack();
  expect(ui.get(".native-trial").element).toBe(deck);
  expect(ui.findAll(".agent-messages__item")).toHaveLength(historyLength);
  expect(deck.getAttribute("data-trial")).toBe("active");
  expect(ui.get('[data-testid="live-switch-1"]').attributes("aria-pressed")).toBe("true");
  expect(ui.get(".native-trial__receipt").text()).toContain("-1.5");
  expect(ui.find('.native-trial__options [aria-busy="true"]').exists()).toBe(false);
  expect(ui.get('[data-testid="live-switch-1"]').text()).toContain("试听中");
  expect(ui.get(".native-trial__deadline i").attributes("style")).toContain("scaleX(1)");
  expect(snapshot.value!.params.treble).toBe(-1.5);
  expect(button("保留当前")).toBeDefined();
  expect(button("继续微调")).toBeDefined();
  // 切换到第二套：从当前值求差，不触碰其他键。
  await click("试听 2");
  expect(commands).toEqual([{ treble: -1.5 }, { treble: -3 }]);
  await ack();
  expect(snapshot.value!.params.treble).toBe(-3);
  const writesBeforeKeep = commands.length;
  await click("保留当前");
  expect(commands).toHaveLength(writesBeforeKeep);
  expect(snapshot.value!.params.treble).toBe(-3);
});

it("人声提高 1 dB 精确锁定一套；不合法数值说明范围与步长；问原因零套", async () => {
  const { ui, ask, click, button, ack, commands, snapshot } = setup();
  await ask("人声提高 1 dB");
  expect(commands).toEqual([]);
  expect(ui.text()).toContain("精确值已锁定");
  expect(button("试听")).toBeDefined();
  expect(button("试听 1")).toBeUndefined();
  await click("试听");
  expect(commands).toEqual([{ speech: 3 }]);
  await ack();
  expect(snapshot.value!.params.speech).toBe(3);
  expect(button("继续微调")).toBeDefined();
  await click("保留当前");
  expect(commands).toEqual([{ speech: 3 }]);
  expect(ui.text()).toContain("已保留当前");

  const invalid = setup();
  await invalid.ask("人声提高 0.25 dB");
  expect(invalid.commands).toEqual([]);
  expect(invalid.ui.text()).toContain("步长 0.1dB");
  expect(invalid.button("试听")).toBeUndefined();

  const zero = setup();
  await zero.ask("怎么没区别");
  expect(zero.commands).toEqual([]);
  expect(zero.button("试听")).toBeUndefined();
});

it("连续再轻一半：从 2→4 后得到 3，再得到 2.5，每次保留不再写 DSP", async () => {
  const { ask, click, ack, commands, snapshot } = setup();
  await ask("人声提高 2 dB");
  await click("试听");
  expect(commands).toEqual([{ speech: 4 }]);
  await ack();
  await click("保留当前");
  // 第一次减半：4 与原点 2 的中点 3。
  await ask("再轻一半");
  expect(commands).toHaveLength(1);
  await click("试听");
  expect(commands.at(-1)).toEqual({ speech: 3 });
  await ack();
  await click("保留当前");
  expect(snapshot.value!.params.speech).toBe(3);
  // 第二次减半：3 → 2.5（仍按同一原点）。
  await ask("再轻一半");
  await click("试听");
  expect(commands.at(-1)).toEqual({ speech: 2.5 });
  await ack();
  await click("保留当前");
  expect(snapshot.value!.params.speech).toBe(2.5);
  // 每次保留都只有一笔试听写入，无第二次 DSP。
  expect(commands).toEqual([{ speech: 4 }, { speech: 3 }, { speech: 2.5 }]);
});

it("L02 当前试听减半、同步 watcher 隔离，存储失败可重试且不重写声音", async () => {
  const { ask, click, ack, commands, snapshot, session, scope } = setup();
  const key = tuningKey(snapshot.value!.outputId, "main");
  await ask("人声提高 2 dB");
  await click("试听");
  await ack();
  await ask("再轻一半");
  expect(commands).toHaveLength(1);
  await click("试听");
  await ack();
  expect(session.presetSnapshot.value?.params.speech).toBe(2);
  expect(localStorage.getItem(key)).toBeNull();
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw Error("quota");
  });
  await click("保留当前");
  await click("重试保存");
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(localStorage.getItem(key)!).speech).toBe(3);
  expect(commands).toEqual([{ speech: 4 }, { speech: 3 }]);
  await ask("撤销");
  expect(commands.at(-1)).toEqual({ speech: 2 });
  scope.stop();
});

it("L03 轮询先到不抢跑，手调等待已核实还原再投递", async () => {
  const { ask, click, snapshot, pending, lastReceipt, session, commands, ack, scope } = setup();
  await ask("人声提高 2 dB");
  await click("试听");
  const s = snapshot.value!;
  const receipt: Receipt = {
    requestId: pending.value,
    status: "applied",
    epoch: s.epoch,
    revision: s.revision + 1,
    appliedFrame: "256",
    effectiveValues: { speech: 3.5 },
  };
  snapshot.value = applyReceipt(s, receipt);
  await nextTick();
  expect(localStorage.length).toBe(0);
  lastReceipt.value = receipt;
  pending.value = "";
  await nextTick();
  const manual = session.edit({ treble: -1 });
  expect(commands).toEqual([{ speech: 4 }, { speech: 2 }]);
  await ack();
  await manual;
  expect(commands.at(-1)).toEqual({ treble: -1 });
  expect(localStorage.length).toBe(0);
  await ack();
  expect(JSON.parse(localStorage.getItem(tuningKey(s.outputId, "main"))!).speech).toBe(2);
  scope.stop();
});

it("L05 聊天只接受纯回答或匹配授权目标和方向的独立工具", () => {
  const goal = "让人声更突出";
  expect(parseLiveChat('{"reply":"听听人声的位置"}', goal).variants).toEqual([]);
  for (const variant of [
    { param: "speech", deltaDb: -1 },
    { param: "bass", deltaDb: 1 },
    { param: "speech", deltaDb: 0.25 },
    { param: "speech", deltaDb: 4 },
  ]) {
    const step = { tool: "propose_live", args: { variants: [variant] } };
    expect(() => parseLiveChat(JSON.stringify({ plan: { mode: "tools", steps: [step] } }), goal)).toThrow();
  }
});

it("L02 连点只留最后一项，扩展候选后从本轮最初基线还原", async () => {
  const { ask, click, ack, commands, scope } = setup();
  await ask("想听得舒服一点");
  await ask("试听 1");
  expect(commands).toHaveLength(0);
  await click("试听 1");
  await click("试听 2");
  await click("试听 1");
  expect(commands).toHaveLength(1);
  await ack();
  expect(commands).toHaveLength(1);
  await ask("人声提高 2 dB");
  await click("试听");
  await ack();
  await click("还原");
  expect(commands).toEqual([{ treble: -1.5 }, { speech: 4 }, { speech: 2, treble: 0 }]);
  await ack();
  expect(localStorage.length).toBe(0);
  scope.stop();
});

it("L04 折叠/过期：受控过期发出有回执的还原，不留下临时试听", async () => {
  vi.useFakeTimers();
  const { ui, ask, click, ack, commands, snapshot } = setup();
  await ask("人声提高 1 dB");
  await click("试听");
  await ack();
  expect(snapshot.value!.params.speech).toBe(3);
  await vi.advanceTimersByTimeAsync(50000);
  expect(ui.text()).toContain("10 秒后自动还原");
  await click("继续试听");
  await vi.advanceTimersByTimeAsync(10001);
  expect(commands).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(50000);
  await nextTick();
  // 到期立即发送还原写回调前值 2。
  expect(commands).toEqual([{ speech: 3 }, { speech: 2 }]);
  expect(ui.text()).toContain("过期");
  await ack();
  expect(snapshot.value!.params.speech).toBe(2);
  expect(ui.text()).toContain("已还原");
});
