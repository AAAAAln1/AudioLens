import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { Reading } from "../../../src/core/live/analysis";
import { bufferPacket, CAPACITY, Mixer, type Packet } from "../../../src/core/live/mix";
import { defaults } from "../../../src/core/live/parameters";
import { capture, MIX_WORDS } from "../../../src/core/live/snapshot";
import { createTake, type Take } from "../../../src/core/live/segments";
import { listTakes, reopen } from "../../../src/workers/live/store";

const rate = 48000;
const binary = readFileSync("src/workers/live/audiolens_live.wasm");
const wasm = new WebAssembly.Module(binary);
afterEach(() => vi.unstubAllGlobals());

// 每次 close 才替换可读版本，失败后保留上次提交的文件。
class Folder {
  children = new Map<string, Folder>();
  files = new Map<string, File>();
  constructor(
    readonly commit: (name: string) => Promise<void>,
    readonly abort: () => void,
  ) {}
  keys() {
    return this.children.keys();
  }
  async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions) {
    if (!this.children.has(name) && options?.create) this.children.set(name, new Folder(this.commit, this.abort));
    const child = this.children.get(name);
    if (!child) throw new DOMException(name, "NotFoundError");
    return child;
  }
  async getFileHandle(name: string, options?: FileSystemGetFileOptions) {
    if (!options?.create && !this.files.has(name)) throw new DOMException(name, "NotFoundError");
    return {
      getFile: async () => this.files.get(name),
      createWritable: async () => {
        let pending: File;
        return {
          write: async (value: Blob | string) => {
            pending = new File([value], name);
          },
          close: async () => {
            await this.commit(name);
            this.files.set(name, pending);
          },
          abort: async () => this.abort(),
        };
      },
    };
  }
  async removeEntry(name: string) {
    this.files.delete(name);
  }
}

interface Reply {
  kind: string;
  id?: number;
  code?: string;
  reading?: Reading;
  recorded?: number;
  take?: Take;
}
async function host() {
  vi.resetModules();
  const commit = vi.fn(async (name: string) => {
    void name;
  });
  const abort = vi.fn();
  const dir = new Folder(commit, abort);
  const root = (await dir.getDirectoryHandle("AudioLens-Live", {
    create: true,
  })) as unknown as FileSystemDirectoryHandle;
  const replies: Reply[] = [],
    returned: Packet[] = [];
  const scope = { onmessage: vi.fn(), postMessage: (m: Reply) => replies.push(structuredClone(m)) };
  const port = {
    onmessage: vi.fn(),
    postMessage: (m: Packet, transfer: Transferable[]) => returned.push(structuredClone(m, { transfer })),
  };
  vi.stubGlobal("self", scope);
  await import("../../../src/workers/live/analysis.worker");
  scope.onmessage({ data: { kind: "init", rate }, ports: [port] });
  const send = (data: object) => port.onmessage({ data });
  const control = (data: object) => scope.onmessage({ data: { ...data, dir } });
  const next = async () => {
    await vi.waitFor(() => expect(replies.length).toBeGreaterThan(0), { interval: 1, timeout: 3000 });
    return replies.shift()!;
  };
  const mix = new Mixer(wasm, rate);
  mix.mask = 1;
  async function arm(id = "take-a") {
    control({ kind: "arm", id: 1, take: createTake(id, rate, mix.mask, 1, Array.from({ length: 4 }, defaults)) });
    expect(await next()).toEqual({ kind: "done", id: 1 });
  }
  async function begin(frame = 0) {
    const state = new Float64Array(MIX_WORDS);
    expect(capture(mix, state)).toBe(true);
    send({ kind: "record", index: 1, frame, state, id: 2 });
    expect(await next()).toEqual({ kind: "done", id: 2 });
  }
  function pcm(frame: number, n = 960, record = true) {
    const packet = { ...bufferPacket(), frame, mask: mix.mask, record };
    const inputs = Array.from({ length: 4 }, (_, i) => [
      new Float32Array(n).fill((i + 1) / 32),
      new Float32Array(n).fill(-(i + 1) / 64),
    ]);
    expect(mix.process(inputs, n)).toBe(true);
    mix.copy(packet, 0, n);
    send(packet);
    return packet;
  }
  return { send, control, arm, begin, next, pcm, mix, returned, replies, root, dir, commit, abort };
}

it("区分试音挂起、无效包与迟到包，归还所有非录制缓冲", async () => {
  const h = await host();
  h.control({ kind: "trial", step: 9, id: 9 });
  expect(await h.next()).toEqual({ kind: "error", id: 9, code: "INVALID_PARAM" });
  h.control({ kind: "trial", step: 0 });
  let frame = 0;
  for (const [kind, step] of [
    ["paused", 1],
    ["muted", 1],
    ["monitoring", 0],
  ] as const) {
    h.control({ kind, step, id: 7 });
    expect(await h.next()).toEqual({ kind: "done", id: 7 });
    expect(h.pcm(frame, 960, false).block.byteLength).toBe(0);
    expect((await h.next()).reading?.progress).toBe(0);
    h.control({ kind, step: 1 - step });
    frame += 960;
  }
  h.pcm(frame, 960, false);
  const reading = (await h.next()).reading!;
  expect(reading.progress).toBe(1);
  expect(reading.meters[0]!.channels.map((c) => c.levelDb)).toEqual([
    expect.closeTo(20 * Math.log10(1 / 32), 5),
    expect.closeTo(20 * Math.log10(1 / 64), 5),
  ]);
  h.pcm(frame, 960, false);
  expect((await h.next()).reading).toMatchObject({ frame: frame + 960, meters: [], alerts: [{ id: 6 }] });
  h.send({ ...bufferPacket(), n: CAPACITY + 1 });
  expect(await h.next()).toEqual({ kind: "error", code: "INCOMPLETE_SESSION" });
  expect(h.returned).toHaveLength(6);
});

it.each([
  { kind: "set", index: 0 },
  { kind: "emergency", index: 2 },
  { kind: "record", index: 3 },
  { kind: "record", index: 1 },
  { kind: "unknown", index: 0 },
])("拒绝无效边界 $kind/$index 并解除写入", async (boundary) => {
  const h = await host();
  await h.arm();
  h.send({ ...boundary, frame: 0 });
  expect(await h.next()).toEqual({ kind: "error", code: "INCOMPLETE_SESSION" });
  h.send({ kind: "record", index: 2, frame: 0, id: 3 });
  expect(await h.next()).toEqual({ kind: "error", code: "INCOMPLETE_SESSION" });
  await h.arm("take-b");
});

it("重复预备不能覆盖旧工程，迟到录音块仍归还", async () => {
  const h = await host();
  await h.arm();
  h.control({ kind: "arm", id: 4 });
  expect(await h.next()).toEqual({ kind: "error", code: "WRITE_STALL" });
  const packet = h.pcm(0);
  expect((await h.next()).kind).toBe("reading");
  await h.arm("take-b");
  expect(packet.block.byteLength).toBe(0);
  expect(h.returned).toHaveLength(1);
});

it.each([
  ["QuotaExceededError", "STORAGE_FULL"],
  ["NotAllowedError", "PERMISSION_DENIED"],
  ["AbortError", "WRITE_STALL"],
])("%s 中断索引提交，保留上一段并允许新录制", async (name, code) => {
  const h = await host();
  await h.arm();
  await h.begin();
  h.pcm(0);
  expect((await h.next()).recorded).toBe(960);
  h.send({ kind: "record", index: 0, frame: 960, id: 3 });
  expect(await h.next()).toEqual({ kind: "done", id: 3 });
  await h.begin(2000);
  h.pcm(2000, 17);
  expect((await h.next()).recorded).toBe(977);
  h.commit.mockImplementation(async (file) => {
    if (file === "session.json") throw new DOMException(file, name);
  });
  h.send({ kind: "record", index: 2, frame: 2017, id: 4 });
  expect(await h.next()).toEqual({ kind: "error", code });
  expect(h.abort).toHaveBeenCalledOnce();
  h.commit.mockResolvedValue(undefined);
  await h.arm("take-b");
  const take = (await listTakes(h.root)).takes[0]!;
  expect(take).toMatchObject({ status: "incomplete", frames: "960" });
  const raw = await reopen(h.root, take, 0);
  expect(await raw.read(959, 2)).toEqual([Float32Array.of(1 / 32), Float32Array.of(-1 / 64)]);
  raw.dispose();
});

it("提交阻塞时诊断独立，缺口只恢复连续前缀", async () => {
  const h = await host();
  await h.arm();
  await h.begin();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  h.commit.mockImplementationOnce(() => gate);
  for (let i = 0; i < 24; i++) {
    h.pcm(i * 2000, 2000);
    expect((await h.next()).recorded).toBe((i + 1) * 2000);
  }
  await vi.waitFor(() => expect(h.returned).toHaveLength(23));
  h.control({ kind: "device", step: rate });
  expect((await h.next()).reading?.alerts).toMatchObject([{ id: 2, frame: String(rate) }]);
  h.send({ type: "gap", frame: rate, n: 17 });
  expect((await h.next()).reading).toMatchObject({ frame: rate + 17, alerts: [{ id: 2 }, { id: 6 }] });
  resume();
  expect(await h.next()).toEqual({ kind: "error", code: "WRITE_STALL" });
  expect(h.returned).toHaveLength(24);
  const found = await listTakes(h.root);
  expect(found.damaged).toEqual([]);
  expect(found.takes).toMatchObject([
    { status: "incomplete", frames: String(rate), gaps: [{ frame: String(rate), n: 17 }] },
  ]);
});
