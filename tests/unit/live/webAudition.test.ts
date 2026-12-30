// @vitest-environment jsdom
import { flushPromises } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { LiveSession } from "../../../src/app/live/session";
import { useWebAudition } from "../../../src/ui/live/webAudition";
import type { Patch } from "../../../src/core/live/parameters";

function setup() {
  const s = new LiveSession();
  Object.assign(s, { graph: { rate: 48000 }, sources: [{ name: "demo" }], state: "running" });
  s.params.speech = 2;
  let revision = 0;
  const snapshot = s.getSnapshot.bind(s);
  vi.spyOn(s, "getSnapshot").mockImplementation(() => ({ ...snapshot(), revision }));
  const write = vi.spyOn(s, "applyWithId").mockImplementation(async (patch: Patch, requestId, _source, remember) => {
    expect(remember).toBe(false);
    Object.assign(s.params, patch);
    revision++;
    s.notify();
    return { status: "applied", requestId, epoch: 0, revision, appliedFrame: String(revision), effectiveValues: patch };
  });
  const ui = useWebAudition(s, vi.fn());
  ui.present([{ speech: 4 }, { treble: -1 }]);
  return { s, ui, write };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("L02 不同键切版恢复基线，保留只记一次，连续减半沿用起点", async () => {
  const { s, ui, write } = setup();
  expect(write).not.toHaveBeenCalled();
  for (const id of ["1", "2", "1"]) {
    await ui.play(id);
    await flushPromises();
    expect(s.params).toMatchObject(id === "1" ? { speech: 4, treble: 0 } : { speech: 2, treble: -1 });
    expect(s.history).toHaveLength(0);
  }
  ui.keep();
  ui.keep();
  expect(write).toHaveBeenCalledTimes(3);
  expect(s.history).toHaveLength(1);
  expect(s.history[0]).toMatchObject({ before: { speech: 2 }, after: { speech: 4 } });
  for (const expected of [3, 2.5]) {
    ui.query.value = "再轻一半";
    ui.ask();
    await ui.play("1");
    await flushPromises();
    ui.keep();
    expect(s.params.speech).toBe(expected);
  }
});
it("L02 连点只保留最后一个目标", async () => {
  const { s, ui, write } = setup();
  await Promise.all(["1", "2", "1"].map((id) => ui.play(id)));
  await flushPromises();
  expect(write).toHaveBeenCalledTimes(1);
  expect(s.params.speech).toBe(4);
  await ui.restore();
  expect(s.params.speech).toBe(2);
});
it("L03 错配回执不保存、不重发、不回滚", async () => {
  const { s, ui, write } = setup();
  write.mockResolvedValueOnce({
    status: "applied",
    requestId: "wrong",
    epoch: 0,
    revision: 1,
    appliedFrame: "1",
    effectiveValues: { speech: 4 },
  });
  await ui.play("1");
  await flushPromises();
  ui.keep();
  await ui.restore();
  expect(ui.uncertain.value).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  expect(s.history).toHaveLength(0);
});
it("L03 急停后禁止写回旧基线", async () => {
  const { s, ui, write } = setup();
  await ui.play("1");
  await flushPromises();
  s.emergency = true;
  s.notify();
  ui.keep();
  await ui.restore();
  expect(write).toHaveBeenCalledTimes(1);
  expect(s.emergency).toBe(true);
  expect(s.history).toHaveLength(0);
});
it("延长试听重新计时，调前和清空均还原参数且不记入调音历史", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const { s, ui, write } = setup();
  await ui.play("1");
  await vi.advanceTimersByTimeAsync(50000);
  ui.extend();
  expect(ui.state.value?.warning).toBe(false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(s.params.speech).toBe(4);
  expect(write).toHaveBeenCalledTimes(1);
  await ui.play("0");
  expect(s.params.speech).toBe(2);
  await ui.play("2");
  await vi.advanceTimersByTimeAsync(0);
  expect(s.params.treble).toBe(-1);
  expect(await ui.clear()).toBe(true);
  expect(s.params.treble).toBe(0);
  expect(ui.transcript.value).toEqual([]);
  expect(s.history).toHaveLength(0);
});
it("L04 50 秒提醒，60 秒按回执自动还原", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const { s, ui, write } = setup();
  await ui.play("1");
  await vi.advanceTimersByTimeAsync(50000);
  expect(ui.state.value?.warning).toBe(true);
  await vi.advanceTimersByTimeAsync(10000);
  expect(s.params.speech).toBe(2);
  expect(write).toHaveBeenCalledTimes(2);
  expect(s.history).toHaveLength(0);
});
