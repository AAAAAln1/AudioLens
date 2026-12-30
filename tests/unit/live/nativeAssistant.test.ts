// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { applyReceipt, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import type { Receipt } from "../../../src/core/live/protocol";
import AgentChat from "../../../src/ui/components/AgentChat.vue";
import NativeAssistant from "../../../src/ui/live/NativeAssistant.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function setup(extra: Partial<NativeSnapshot> = {}) {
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
    params: { ...defaults(), speech: 2, bass: -3 },
    ...extra,
  };
  caps.value = {
    speech: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
  };
  const commands: Patch[] = [];
  async function edit(patch: Patch) {
    pending.value = `local-${commands.push(patch)}`;
  }
  const ui = mount(NativeAssistant, { props: { port: { ...client, edit }, output: "耳机", levels: null } });
  const ask = async (text: string) => {
    const input = ui.get("textarea");
    await input.setValue(text);
    await input.trigger("keydown", { key: "Enter" });
  };
  const click = async (text: string) => {
    const button = ui.findAll("button").find((b) => b.text() === text);
    expect(button, ui.text()).toBeDefined();
    await button!.trigger("click");
  };
  async function ack(value: number, requestId = pending.value) {
    const s = snapshot.value!;
    const receipt: Receipt = {
      status: "applied",
      requestId,
      epoch: s.epoch,
      revision: s.revision + 1,
      appliedFrame: "256",
      effectiveValues: { speech: value },
    };
    snapshot.value = applyReceipt(s, receipt);
    lastReceipt.value = receipt;
    pending.value = "";
    await nextTick();
  }
  return { ui, ask, click, ack, commands, snapshot, pending, caps, client };
}

it("复用 AgentChat，按回执保留人声，减半只算增量，逐次撤销与重做", async () => {
  const { ui, ask, click, ack, commands, snapshot } = setup();
  expect(ui.getComponent(AgentChat).text()).toContain("正在调 · 电脑声音 · 耳机");
  await ask("歌声靠前一点，低音别动。");
  expect(commands).toEqual([]);
  await click("试听");
  expect(commands).toEqual([{ speech: 6 }]);
  expect(ui.text()).toContain("等待本机");
  await ack(5);
  await click("保留当前");
  await ask("再轻一半。");
  await click("试听");
  await ack(3.5);
  await click("保留当前");
  await ask("撤销刚才那步。");
  await ack(5);
  await ask("撤销");
  await ack(2);
  await click("重做");
  await ack(5);
  expect(commands).toEqual([6, 3.5, 5, 2, 5].map((speech) => ({ speech })));
  expect(snapshot.value!.params.bass).toBe(-3);
  expect(fetch).not.toHaveBeenCalled();
});

it("还原未保留试听时保留前一步历史，不把回执前的请求当成功", async () => {
  const { ui, click, ask, ack, commands } = setup();
  await ask("人声更清晰");
  await click("试听");
  await ack(6);
  await click("保留当前");
  await ask("减半");
  await click("试听");
  await ack(4);
  await click("还原");
  expect(ui.text()).not.toContain("已还原");
  await ack(6);
  await ask("撤销");
  expect(commands).toEqual([6, 4, 6, 2].map((speech) => ({ speech })));
});

it.each(["换输出", "手调", "急停", "授权撤回", "待处理命令", "换会话"])("%s 使试听失效且不补写", async (change) => {
  const { ui, click, ask, ack, commands, snapshot, caps, pending } = setup();
  await ask("人声靠前");
  await click("试听");
  await ack(6);
  const s = snapshot.value!;
  if (change === "换输出") snapshot.value = { ...s, outputId: "de".repeat(32) };
  if (change === "换会话") snapshot.value = { ...s, sessionId: "other" };
  if (change === "手调") snapshot.value = { ...s, revision: s.revision + 1, params: { ...s.params, speech: 3 } };
  if (change === "急停") snapshot.value = { ...s, emergency: true };
  if (change === "授权撤回") caps.value = {};
  if (change === "待处理命令") pending.value = "external";
  await nextTick();
  expect(ui.findAll("button").some((button) => ["还原", "保留当前"].includes(button.text()))).toBe(false);
  await ask("还原");
  expect(commands).toHaveLength(1);
});

it("错误请求号和迟到的正确回执均不能恢复审批", async () => {
  const { ask, ack, click, commands, ui } = setup();
  await ask("对白听不清");
  await click("试听");
  await ack(6, "other");
  expect(ui.text()).toContain("已失效");
  await ack(6, "local-1");
  await ask("撤销");
  expect(commands).toHaveLength(1);
});

it("过期和设备切换使尚未试听的建议失效", async () => {
  vi.useFakeTimers();
  const { ask, ui, commands, snapshot } = setup();
  await ask("歌声靠前一点");
  await vi.advanceTimersByTimeAsync(60001);
  expect(ui.text()).toContain("已过期");
  await ask("歌声靠前一点");
  snapshot.value = { ...snapshot.value!, epoch: 3 };
  await nextTick();
  expect(ui.text()).toContain("已失效");
  await ask("试听");
  expect(commands).toEqual([]);
});

it("连续减半从原始人声增量计算，手动改动后不能撤销", async () => {
  const { ask, ack, click, commands, snapshot, ui } = setup();
  for (const value of [6, 4, 3]) {
    await ask(value === 6 ? "歌声靠前" : "减半");
    await click("试听");
    expect(commands.at(-1)).toEqual({ speech: value });
    await ack(value);
    await click("保留当前");
  }
  const s = snapshot.value!;
  snapshot.value = { ...s, revision: s.revision + 1, params: { ...s.params, speech: -2 } };
  await nextTick();
  expect(ui.text()).toContain("失效");
  await ask("撤销");
  expect(commands).toHaveLength(3);
});

it("试听前复核峰值，峰值较高时收窄建议，满幅时停止提升", async () => {
  const { ask, click, ui, commands } = setup();
  await ask("歌声靠前");
  await ui.setProps({ levels: [[0, 0, 0.6, 0.7], [], []] });
  await click("试听");
  expect(commands).toEqual([]);
  await ask("歌声靠前");
  expect(ui.text()).toContain("2 → 4 dB");
  await ui.setProps({ levels: [[0, 0, 1, 0.7], [], []] });
  await click("试听");
  expect(commands).toEqual([]);
});

it("拒绝越权、混合指令及没有前序记录的减半", async () => {
  const { ask, commands, ui } = setup();
  for (const text of [
    "减半",
    "打开麦克风",
    "开始录音",
    "调高系统音量",
    "人声靠前并切换设备",
    "解除静音",
    "不要调人声",
  ]) {
    await ask(text);
    expect(ui.findAll("button").some((b) => b.text() === "试听")).toBe(false);
  }
  expect(commands).toEqual([]);
});

it.each<Partial<NativeSnapshot>>([
  { mode: "monitor" },
  { outputSuppressed: true },
  { emergency: true },
  { params: { ...defaults(), bypass: 1 } },
])("不可试听的路径不给出写入入口 %o", async (extra) => {
  const { ui, ask, commands } = setup(extra);
  await ask("人声更清楚");
  expect(ui.findAll("button").some((b) => b.text() === "试听")).toBe(false);
  expect(commands).toEqual([]);
});
