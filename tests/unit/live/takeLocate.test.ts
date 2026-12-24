// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { webcrypto } from "node:crypto";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick, shallowReactive } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaults } from "../../../src/core/live/parameters";
import { createTake, digest, header } from "../../../src/core/live/segments";
import { locateTake, readTakeClip } from "../../../src/core/live/takeLocate";
import TakeLocator from "../../../src/ui/live/TakeLocator.vue";
import type { LiveSession } from "../../../src/app/live/session";

enableAutoUnmount(afterEach);
beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const rate = 48000;
const base = 9007199254740993n;
const frame = (n: number) => String(base + BigInt(n));
const blob = (...parts: (string | ArrayBuffer | Float32Array)[]) => new NodeBlob(parts) as unknown as Blob;

async function fixture() {
  const saved = createTake("take-abc", rate, 1, 3, Array.from({ length: 4 }, defaults));
  saved.status = "complete";
  saved.frames = "600";
  const record = (n: number) => ({ kind: "record", channel: -1, frame: frame(n), stateHash: "a".repeat(64) });
  saved.events = [
    record(0),
    { kind: "pause", channel: -1, frame: frame(400) },
    record(1000),
    { kind: "stop", channel: -1, frame: frame(1200) },
  ];
  const files = new Map<string, Blob>();
  for (const track of saved.tracks) {
    track.startFrame = frame(0);
    track.frameCount = saved.frames;
    for (const [index, n] of [0, 200, 1000].entries()) {
      const data = Float32Array.from({ length: 400 }, (_, i) => (i % 2 ? -1 : 1) * (n + Math.floor(i / 2)));
      const file = blob(header(rate, 200), data);
      files.set(`tracks/${track.id}/0000000${index}.wav`, file);
      track.segments.push({
        index,
        n: 200,
        bytes: file.size,
        frame: frame(n),
        sessionFrame: String(index * 200),
        committed: true,
        sha256: await digest(await file.arrayBuffer()),
      });
    }
  }
  files.set("session.json", blob(JSON.stringify(saved)));
  files.set("events.ndjson", blob(saved.events.map((e) => JSON.stringify(e) + "\n").join("")));
  files.set("markers.ndjson", blob(""));
  files.set(
    "checksums.json",
    blob(JSON.stringify(saved.tracks.map((t) => ({ id: t.id, sha256: t.segments.map((s) => s.sha256) })))),
  );
  const read = vi.fn(async (...path: string[]) => {
    const file = files.get(path.join("/"));
    if (!file) throw new DOMException("missing", "NotFoundError");
    return file;
  });
  const context = { saved, rate, recentTakeId: saved.id, epoch: 3 };
  function hit(n: number, tap = 0) {
    const result = locateTake(context, tap, frame(n));
    if (result.error) throw Error(result.error);
    return result;
  }
  return { files, read, context, hit };
}

it("保留大整数图帧，扣除暂停，混音延迟可以跨连续分段但不能跨暂停", async () => {
  const { context, hit } = await fixture();
  expect(hit(0)).toMatchObject({ position: 0, offset: 0, from: 0, count: 400 });
  expect(hit(136, 5)).toMatchObject({ position: 200, segment: 1, offset: 0 });
  expect(hit(399, 4).position).toBe(399);
  expect(hit(1000, 5)).toMatchObject({ position: 464, offset: 64, from: 400, count: 200 });
  expect(locateTake(context, 5, frame(336)).error).toBe("delay");
  for (const n of [-1, 1200]) expect(locateTake(context, 0, frame(n)).error).toBe("outside");
  for (const n of [400, 999]) expect(locateTake(context, 0, frame(n)).error).toBe("paused");
  context.saved.events.splice(-1, 0, { kind: "pause", frame: frame(1200), channel: -1 });
  context.saved.events.at(-1)!.frame = frame(1300);
  expect(locateTake(context, 0, frame(1200)).error).toBe("paused");
});

it("拒绝缺测、不同工程、时钟代次、采样率及不可信索引", async () => {
  const { context } = await fixture();
  for (const value of ["", "-1", "1.2", "01", "18446744073709551616"])
    expect(locateTake(context, 0, value).error).toBe("missing");
  expect(locateTake(context, 2, frame(0)).error).toBe("missing");
  expect(locateTake({ ...context, saved: null }, 0, frame(0)).error).toBe("missing");
  for (const recentTakeId of ["", "take-b"])
    expect(locateTake({ ...context, recentTakeId }, 0, frame(0)).error).toBe("project");
  for (const patch of [{ epoch: 4 }, { rate: 44100 }])
    expect(locateTake({ ...context, ...patch }, 0, frame(0)).error).toBe("epoch");
  context.saved.status = "incomplete";
  expect(locateTake(context, 0, frame(0)).error).toBe("damaged");
  context.saved.status = "complete";
  context.saved.tracks[0]!.segments[1]!.sessionFrame = "199";
  expect(locateTake(context, 0, frame(0)).error).toBe("damaged");
});

it("准确回读跨段左右声道，不读取其他轨或暂停后的文件", async () => {
  const { read, hit } = await fixture();
  const signal = new AbortController().signal;
  const [l, r] = await readTakeClip(hit(199), read, signal);
  expect(l).toHaveLength(400);
  expect(l!.slice(199, 201)).toEqual(new Float32Array([199, 200]));
  expect(r![399]).toBe(-399);
  expect(read.mock.calls.filter((a) => a.length === 3).map((a) => a.join("/"))).toEqual([
    "tracks/raw1/00000000.wav",
    "tracks/raw1/00000001.wav",
  ]);
  expect((await readTakeClip(hit(1100), read, signal))[0]![0]).toBe(1000);
});

it.each(["session.json", "events.ndjson", "checksums.json", "tracks/raw1/00000001.wav"])(
  "拒绝损坏文件 %s",
  async (name) => {
    const { read, files, hit } = await fixture();
    const bytes = await files.get(name)!.arrayBuffer();
    new Uint8Array(bytes)[bytes.byteLength - 1] = 33;
    files.set(name, blob(bytes));
    await expect(readTakeClip(hit(100), read, new AbortController().signal)).rejects.toThrow("INCOMPLETE_SESSION");
  },
);

async function panel() {
  const { read, context } = await fixture();
  const node = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() };
  const ctx = Object.assign(new EventTarget(), {
    state: "running",
    sampleRate: rate,
    sinkId: "usb",
    destination: {},
    createBuffer: vi.fn((_channels: number, n: number) => ({ getChannelData: () => new Float32Array(n) })),
    createBufferSource: vi.fn(() => node),
  });
  function dir(path: string[] = []): object {
    return {
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        expect(opts?.create).toBeFalsy();
        return dir([...path, name]);
      },
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        expect(opts?.create).toBeFalsy();
        expect(path.slice(0, 2)).toEqual(["AudioLens-Live", "take-abc"]);
        return { getFile: () => read(...path.slice(2), name) };
      },
    };
  }
  const listDevices = vi.fn(async () => [{ kind: "audiooutput", id: "usb", label: "模拟耳机" }]);
  const session = shallowReactive({
    ...context,
    graph: { context: ctx },
    dir: dir(),
    listening: -1,
    state: "running",
    recording: "off",
    emergency: false,
    output: "usb",
    getSnapshot: () => ({ epoch: 3 }),
    listDevices,
  });
  const ui = mount(TakeLocator, {
    props: { session: session as unknown as LiveSession, track: 0, visible: true, disabled: false },
  });
  ui.vm.locate(frame(200));
  await nextTick();
  const click = () => ui.get("button").trigger("click");
  async function prepare() {
    await click();
    await vi.waitFor(() => expect(ui.text()).toContain("模拟耳机"));
  }
  return { ui, session, ctx, node, click, prepare, read, listDevices };
}

it("定位和校验不自动播，明确确认后仅接当前端点，紧急静音同步断开", async () => {
  const { ui, session, ctx, node, click, prepare, read } = await panel();
  expect(read).not.toHaveBeenCalled();
  await prepare();
  expect(ctx.createBufferSource).not.toHaveBeenCalled();
  await click();
  expect(node.connect).toHaveBeenCalledOnce();
  expect(node.connect).toHaveBeenCalledWith(ctx.destination);
  expect(node.start).toHaveBeenCalledOnce();
  session.emergency = true;
  expect(node.disconnect).toHaveBeenCalledOnce();
  expect(node.stop).toHaveBeenCalledOnce();
  await nextTick();
  expect(ui.get("button").attributes("disabled")).toBeDefined();
  session.emergency = false;
  await nextTick();
  expect(node.start).toHaveBeenCalledOnce();
});

it("端点变化立即停止，不能自动恢复", async () => {
  const { ctx, node, click, prepare, ui } = await panel();
  await prepare();
  await click();
  ctx.dispatchEvent(new Event("sinkchange"));
  expect(node.stop).toHaveBeenCalledOnce();
  expect(node.disconnect).toHaveBeenCalledOnce();
  await nextTick();
  expect(ui.text()).toContain("试听已取消");
  expect(node.start).toHaveBeenCalledOnce();
});

it("在枚举设备期间取消，迟到结果不能继续读盘或启动试听", async () => {
  const { listDevices, click, ui, read, ctx } = await panel();
  let release!: () => void;
  listDevices.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return [{ kind: "audiooutput", id: "usb", label: "模拟耳机" }];
  });
  await click();
  expect(ui.get("button").text()).toBe("取消");
  await click();
  release();
  await flushPromises();
  expect(read).not.toHaveBeenCalled();
  expect(ctx.createBufferSource).not.toHaveBeenCalled();
});

it("拒绝默认输出、读回不符和确认前切换设备", async () => {
  const { session, ctx, click, prepare, read, ui } = await panel();
  for (const id of ["", "default", "communications", "other"]) {
    session.output = id;
    ctx.sinkId = id === "other" ? "usb" : id;
    await click();
    expect(ui.text()).toContain("无法核实");
  }
  expect(read).not.toHaveBeenCalled();
  session.output = "usb";
  await prepare();
  ctx.sinkId = "other";
  await click();
  expect(ctx.createBufferSource).not.toHaveBeenCalled();
});

it("切换分轨、隐藏面板与迟到结果不会复用旧片段", async () => {
  const { ui, ctx, node, prepare, click, session } = await panel();
  await prepare();
  await ui.setProps({ track: 5 });
  expect(ui.text()).toContain("录音帧 264");
  expect(ui.text()).not.toContain("模拟耳机");
  await prepare();
  await click();
  await ui.setProps({ visible: false });
  expect(node.stop).toHaveBeenCalledOnce();
  await ui.setProps({ visible: true });
  await click();
  session.recentTakeId = "";
  await flushPromises();
  expect(ui.text()).toContain("工程");
  expect(ctx.createBufferSource).toHaveBeenCalledOnce();
});
