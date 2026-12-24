// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { effectScope, nextTick, watch } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { equalizerGesture } from "../../../src/app/live/equalizerGesture";
import { nativeClient } from "../../../src/app/live/nativeClient";
import { applyReceipt, transaction } from "../../../src/app/live/nativeProtocol";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import type { Receipt } from "../../../src/core/live/protocol";
import SystemEqualizer from "../../../src/ui/live/SystemEqualizer.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  vi.useRealTimers();
});
const id = "g10.0";
function setup() {
  vi.useFakeTimers();
  const client = nativeClient();
  const { snapshot, pending, caps, lastReceipt } = client;
  snapshot.value = {
    sessionId: "live",
    epoch: 2,
    revision: 5,
    sequence: 4,
    frame: "128",
    rate: 48000,
    state: "running",
    recording: "active",
    emergency: false,
    channelId: "main",
    mode: "loopback",
    outputId: "ab".repeat(32),
    inputId: "cd".repeat(32),
    callbacks: 2,
    periodFrames: 64,
    bufferFrames: 128,
    params: { ...defaults(), [id]: -1 },
  };
  caps.value = {
    [id]: { supported: true, authorization: "granted", backend: "native", range: [-12, 12], reasonCode: null },
  };
  const commands: ReturnType<typeof transaction>[] = [];
  async function edit(patch: Patch) {
    const requestId = `eq-${commands.length}`;
    commands.push(transaction(snapshot.value!, caps.value, patch, requestId));
    pending.value = requestId;
  }
  const scope = effectScope();
  const gesture = scope.run(() => equalizerGesture({ ...client, edit }))!;
  const ui = mount(SystemEqualizer, {
    props: { gesture, snapshot: snapshot.value, caps: caps.value, disabled: false },
  });
  scope.run(() =>
    watch([snapshot, pending], () => {
      void ui.setProps({ snapshot: snapshot.value!, disabled: !!pending.value });
    }),
  );
  const band = ui.get<HTMLInputElement>(`[data-testid="system-eq-${id}"]`);
  const undo = ui.get<HTMLButtonElement>('[data-testid="system-eq-undo"]');
  async function input(value: number, pause = 16) {
    band.element.value = String(value);
    await band.trigger("input");
    await vi.advanceTimersByTimeAsync(pause);
  }
  async function ack(value: number, requestId = pending.value) {
    const s = snapshot.value!;
    const r: Receipt = {
      status: "applied",
      requestId,
      epoch: s.epoch,
      revision: s.revision + 1,
      appliedFrame: String(s.revision * 128),
      effectiveValues: { [id]: value },
    };
    snapshot.value = applyReceipt(s, r);
    lastReceipt.value = r;
    pending.value = "";
    await nextTick();
  }
  return { band, undo, input, ack, commands, snapshot, gesture, scope, pending };
}

it("按住停留三次均在松手前下发，松手不重发，一次撤销回到非零起点", async () => {
  const { band, undo, input, ack, commands, snapshot, scope } = setup();
  await band.trigger("pointerdown");
  for (const [i, value] of [-8, 2, 7].entries()) {
    await input(value);
    expect(band.element.disabled).toBe(false);
    expect(commands[i]).toMatchObject({ baseRevision: 5 + i, args: { edits: [{ param: id, value }] } });
    await ack(value);
    expect(snapshot.value!.params[id]).toBe(value);
    expect(undo.element.disabled).toBe(true);
  }
  for (const event of ["pointerup", "change", "blur"]) await band.trigger(event);
  expect(commands).toHaveLength(3);
  expect(band.element.value).toBe("7");
  await undo.trigger("click");
  expect(commands[3]).toMatchObject({ baseRevision: 8, args: { edits: [{ param: id, value: -1 }] } });
  await ack(-1);
  expect(undo.element.disabled).toBe(true);
  expect(band.element.value).toBe("-1");
  scope.stop();
});

it("合并帧内及在途更新，松手保留末值，限幅后显示真实有效值", async () => {
  const { band, input, ack, commands, scope } = setup();
  await input(1, 8);
  await input(2, 8);
  await input(3);
  await input(4);
  await band.trigger("pointerup");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ args: { edits: [{ value: 2 }] } });
  await ack(2);
  expect(band.element.value).toBe("4");
  expect(commands[1]).toMatchObject({ baseRevision: 6, args: { edits: [{ value: 4 }] } });
  await ack(3.5);
  expect(band.element.value).toBe("3.5");
  expect(commands).toHaveLength(2);
  scope.stop();
});

it.each(["pointercancel", "keydown"])("%s 取消在途试听，丢弃末值并以新修订恢复起点", async (event) => {
  const { band, undo, input, ack, commands, scope } = setup();
  await input(5);
  await input(6);
  await band.trigger(event, { key: "Escape" });
  await ack(5);
  expect(commands[1]).toMatchObject({ baseRevision: 6, args: { edits: [{ value: -1 }] } });
  await ack(-1);
  await band.trigger("change");
  expect(commands).toHaveLength(2);
  expect(undo.element.disabled).toBe(true);
  expect(band.element.value).toBe("-1");
  scope.stop();
});

it("外部回执抢先时中止，后续拖动和取消都不覆盖新值", async () => {
  const { band, input, ack, commands, gesture, scope } = setup();
  await input(2);
  await input(4);
  await ack(-7, "other");
  expect(gesture.interrupted.value).toBe(true);
  await input(8);
  expect(band.element.value).toBe("-7");
  await band.trigger("pointercancel");
  expect(commands).toHaveLength(1);
  await band.trigger("pointerdown");
  await input(3);
  expect(commands).toHaveLength(2);
  scope.stop();
});

it("取消新手势保留上一步，撤销被拒后原修订仍可重试", async () => {
  const { band, input, ack, commands, pending, undo, scope } = setup();
  await input(4);
  await ack(4);
  await band.trigger("pointerup");
  await input(7);
  await ack(7);
  await band.trigger("pointercancel");
  await ack(4);
  await undo.trigger("click");
  expect(commands[3]).toMatchObject({ baseRevision: 8, args: { edits: [{ value: -1 }] } });
  pending.value = "";
  await nextTick();
  expect(undo.element.disabled).toBe(false);
  await undo.trigger("click");
  await ack(-1);
  expect(undo.element.disabled).toBe(true);
  scope.stop();
});

it("取消未发出的更新不产生事务，换会话后不能撤销旧曲线", async () => {
  const { band, input, ack, commands, snapshot, undo, scope } = setup();
  await input(5, 1);
  await band.trigger("pointercancel");
  await vi.advanceTimersByTimeAsync(20);
  expect(commands).toHaveLength(0);
  await band.trigger("pointerdown");
  await input(3);
  await ack(3);
  await band.trigger("change");
  expect(undo.element.disabled).toBe(false);
  snapshot.value = { ...snapshot.value!, epoch: 3 };
  await nextTick();
  expect(undo.element.disabled).toBe(true);
  scope.stop();
});
