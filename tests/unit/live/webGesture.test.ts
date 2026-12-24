import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "../../../src/app/live/session";
import type { WebGraph } from "../../../src/app/live/graph";
import { WebGesture, type GestureReceipt, type GestureTarget } from "../../../src/app/live/webGesture";
import type { Patch } from "../../../src/core/live/parameters";

vi.mock("../../../src/app/sample-loader", () => ({
  loadSampleAsset: vi.fn(async () => new File(["pcm"], "AudioLens 宣传片.mp4", { type: "video/mp4" })),
}));

class Host implements GestureTarget {
  params: Patch;
  selected = 0;
  revision = 0;
  frame = 0;
  calls: Patch[] = [];
  records: { before: Patch; after: Patch; frame: string; source: string }[] = [];
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;
  constructor(initial: Patch) {
    this.params = { ...initial };
  }
  getSnapshot() {
    return { epoch: 1, revision: this.revision };
  }
  async preview(patch: Patch, source = ""): Promise<GestureReceipt> {
    void source;
    this.calls.push({ ...patch });
    if (this.gate) await this.gate;
    Object.assign(this.params, patch);
    this.revision++;
    this.frame++;
    return { appliedFrame: String(this.frame * 128), effectiveValues: { ...patch } };
  }
  recordGesture(before: Patch, after: Patch, frame: string, source = "") {
    this.records.push({ before: { ...before }, after: { ...after }, frame, source });
  }
  release() {
    this.open?.();
    this.gate = null;
    this.open = null;
  }
  hold() {
    this.gate = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }
}

class Media extends EventTarget {
  loop = false;
  preload = "";
  paused = true;
  onloadeddata?: () => void;
  onerror?: () => void;
  private url = "";
  get src() {
    return this.url;
  }
  set src(value: string) {
    this.url = value;
    queueMicrotask(() => this.onloadeddata?.());
  }
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  removeAttribute = vi.fn();
  load = vi.fn();
}

function live() {
  let frame = 0;
  const control = vi.fn(async () => String((frame += 1) * 128));
  const context = {
    currentTime: 0,
    resume: vi.fn(async () => {}),
    createGain: () => ({
      gain: { value: 0, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
      disconnect: vi.fn(),
    }),
    createMediaElementSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
  };
  const graph = {
    rate: 48000,
    context,
    connect: vi.fn(),
    control,
    observation: vi.fn(),
    request: vi.fn(async () => "0"),
    close: vi.fn(async () => {}),
  };
  const session = new LiveSession();
  session.graph = graph as unknown as WebGraph;
  session.state = "ready";
  return { session, graph, control };
}

let active: LiveSession | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Audio", Media);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:demo");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});
afterEach(async () => {
  if (active) await active.close();
  active = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("网页连续拖动事务", () => {
  it("拖动期间按间隔合并预览，松手前已生效，整次拖动只记一条撤销", async () => {
    const host = new Host({ "g10.0": 0, "input.gainDb": 0 });
    const gesture = new WebGesture(host, { interval: 16, source: "拖动" });
    gesture.begin({ "g10.0": 0 });
    gesture.preview({ "g10.0": -2 });
    gesture.preview({ "g10.0": -4 });
    expect(host.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(16);
    expect(host.calls).toEqual([{ "g10.0": -4 }]);
    expect(host.params["g10.0"]).toBe(-4);
    expect(host.records).toHaveLength(0);
    gesture.preview({ "g10.0": -6 });
    await vi.advanceTimersByTimeAsync(16);
    expect(host.calls).toEqual([{ "g10.0": -4 }, { "g10.0": -6 }]);
    expect(host.records).toHaveLength(0);
    await expect(gesture.finish()).resolves.toBe(true);
    expect(host.records).toHaveLength(1);
    expect(host.records[0]).toMatchObject({
      before: { "g10.0": 0 },
      after: { "g10.0": -6 },
      source: "拖动",
    });
    expect(gesture.active).toBe(false);
  });

  it("在途预览只保留最新目标，回执后补发末值，仍只记一步", async () => {
    const host = new Host({ "g10.0": 0 });
    const gesture = new WebGesture(host, { interval: 16, source: "拖动" });
    host.hold();
    gesture.begin({ "g10.0": 0 });
    gesture.preview({ "g10.0": -1 });
    await vi.advanceTimersByTimeAsync(16);
    expect(host.calls).toEqual([{ "g10.0": -1 }]);
    gesture.preview({ "g10.0": -2 });
    gesture.preview({ "g10.0": -3 });
    await vi.advanceTimersByTimeAsync(16);
    expect(host.calls).toHaveLength(1);
    host.release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(16);
    expect(host.calls).toEqual([{ "g10.0": -1 }, { "g10.0": -3 }]);
    expect(host.params["g10.0"]).toBe(-3);
    await expect(gesture.finish()).resolves.toBe(true);
    expect(host.records).toHaveLength(1);
    expect(host.records[0]).toMatchObject({ before: { "g10.0": 0 }, after: { "g10.0": -3 } });
  });

  it("取消手势恢复起始声音且不记撤销", async () => {
    const host = new Host({ "g10.0": -1 });
    const gesture = new WebGesture(host, { interval: 16, source: "拖动" });
    gesture.begin({ "g10.0": -1 });
    gesture.preview({ "g10.0": -5 });
    await vi.advanceTimersByTimeAsync(16);
    expect(host.params["g10.0"]).toBe(-5);
    await expect(gesture.finish(true)).resolves.toBe(false);
    expect(host.params["g10.0"]).toBe(-1);
    expect(host.calls).toEqual([{ "g10.0": -5 }, { "g10.0": -1 }]);
    expect(host.records).toHaveLength(0);
    expect(gesture.active).toBe(false);
  });

  it("未产生变化的按下与松开不发送预览也不标记成功", async () => {
    const host = new Host({ "g10.0": 0 });
    const gesture = new WebGesture(host, { interval: 16, source: "拖动" });
    gesture.begin({ "g10.0": 0 });
    gesture.preview({ "g10.0": 0 });
    await vi.advanceTimersByTimeAsync(32);
    expect(host.calls).toHaveLength(0);
    await expect(gesture.finish()).resolves.toBe(false);
    expect(host.records).toHaveLength(0);
  });

  it("余量修正随整次手势一起记录，拒绝修正则恢复起点", async () => {
    const host = new Host({ "g10.0": 0, "input.gainDb": 0 });
    let allow = true;
    const gesture = new WebGesture(host, {
      interval: 16,
      source: "拖动",
      adjust: ({ after }) => (allow ? { ...after, "input.gainDb": -6 } : null),
    });
    gesture.begin({ "g10.0": 0 });
    gesture.preview({ "g10.0": 6 });
    await vi.advanceTimersByTimeAsync(16);
    await expect(gesture.finish()).resolves.toBe(true);
    expect(host.params).toEqual({ "g10.0": 6, "input.gainDb": -6 });
    expect(host.records).toEqual([
      {
        before: { "g10.0": 0, "input.gainDb": 0 },
        after: { "g10.0": 6, "input.gainDb": -6 },
        frame: expect.any(String),
        source: "拖动",
      },
    ]);

    allow = false;
    gesture.begin({ "g10.0": 6 });
    gesture.preview({ "g10.0": 10 });
    await vi.advanceTimersByTimeAsync(16);
    expect(host.params["g10.0"]).toBe(10);
    await expect(gesture.finish()).resolves.toBe(false);
    expect(host.params["g10.0"]).toBe(6);
    expect(host.records).toHaveLength(1);
  });

  it("拖动期间外部修改引发冲突时中止，不覆盖较新值", async () => {
    const host = new Host({ "g10.0": 0 });
    const gesture = new WebGesture(host, { interval: 16, source: "拖动" });
    gesture.begin({ "g10.0": 0 });
    gesture.preview({ "g10.0": -2 });
    await vi.advanceTimersByTimeAsync(16);
    host.params["g10.0"] = 5;
    await expect(gesture.finish()).rejects.toThrow("REVISION_CONFLICT");
    expect(host.calls).toHaveLength(1);
    expect(host.params["g10.0"]).toBe(5);
    expect(host.records).toHaveLength(0);
  });
});

describe("网页会话与连续拖动回执", () => {
  it("W 拖动预览逐个到达工作线程回执，松手一条撤销，取消恢复起点", async () => {
    const { session, control } = live();
    active = session;
    await session.load("demo");
    expect(session.params["g10.2"]).toBe(0);
    const sets = () => control.mock.calls.filter(([kind]) => kind === "set").length;
    const base = sets();
    const gesture = new WebGesture(session, { interval: 16, source: "拖动" });
    gesture.begin({ "g10.2": 0 });
    gesture.preview({ "g10.2": -2 });
    await vi.advanceTimersByTimeAsync(16);
    expect(session.params["g10.2"]).toBe(-2);
    expect(sets()).toBe(base + 1);
    expect(session.history).toHaveLength(0);
    expect(control).toHaveBeenLastCalledWith("set", 0, expect.objectContaining({ "g10.2": -2 }), { "g10.2": -2 });
    gesture.preview({ "g10.2": -5 });
    await vi.advanceTimersByTimeAsync(16);
    expect(session.params["g10.2"]).toBe(-5);
    expect(sets()).toBe(base + 2);
    expect(session.history).toHaveLength(0);
    await expect(gesture.finish()).resolves.toBe(true);
    expect(session.history).toHaveLength(1);
    expect(session.history[0]).toMatchObject({
      index: 0,
      source: "拖动",
      before: { "g10.2": 0 },
      after: { "g10.2": -5 },
    });
    await session.undo();
    expect(session.params["g10.2"]).toBe(0);
    expect(session.history).toHaveLength(0);
    expect(session.redo).toHaveLength(1);
    await session.undo(true);
    expect(session.params["g10.2"]).toBe(-5);

    const cancel = new WebGesture(session, { interval: 16, source: "拖动" });
    cancel.begin({ "g10.2": -5 });
    cancel.preview({ "g10.2": -9 });
    await vi.advanceTimersByTimeAsync(16);
    expect(session.params["g10.2"]).toBe(-9);
    await expect(cancel.finish(true)).resolves.toBe(false);
    expect(session.params["g10.2"]).toBe(-5);
    expect(session.history).toHaveLength(1);
  });
});
