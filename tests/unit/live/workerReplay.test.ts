import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createTake } from "../../../src/core/live/segments";
import { Mixer, bufferPacket, CAPACITY } from "../../../src/core/live/mix";
import { renderTake } from "../../../src/app/live/replay";
import legacy from "../../../config/live-legacy-dsp.json";
import { defaults } from "../../../src/core/live/parameters";
import { capture, MIX_WORDS } from "../../../src/core/live/snapshot";
import { Writer } from "../../../src/workers/live/store";
import current from "../../../config/live-dsp.json";
import { voicePreset } from "../../../src/core/live/voiceCopy";

const rate = 48000;
const bytes = Uint8Array.from(readFileSync("src/workers/live/audiolens_live.wasm")).buffer;
const oldBytes = Uint8Array.from(readFileSync("src/workers/live/audiolens_v2_legacy.wasm")).buffer;
const initial = Array.from({ length: 4 }, () => defaults());
afterEach(() => vi.unstubAllGlobals());

class Host {
  files = new Map<string, File>();
  dirs = new Set<string>();
  root(): FileSystemDirectoryHandle {
    return this.dir("");
  }
  private dir(prefix: string): FileSystemDirectoryHandle {
    const missing = () => {
      throw new DOMException("missing", "NotFoundError");
    };
    return {
      getDirectoryHandle: async (name: string, options?: FileSystemGetDirectoryOptions) => {
        const path = prefix + name;
        if (options?.create) this.dirs.add(path);
        if (!this.dirs.has(path)) missing();
        return this.dir(path + "/");
      },
      getFileHandle: async (name: string, options?: FileSystemGetFileOptions) => {
        const path = prefix + name;
        if (!options?.create && !this.files.has(path)) missing();
        return {
          getFile: async () => this.files.get(path) ?? missing(),
          createWritable: async () => {
            let value: File;
            return {
              write: async (data: Blob | string) => {
                value = new File([data], name);
              },
              close: async () => {
                this.files.set(path, value);
              },
              abort: async () => undefined,
            };
          },
        };
      },
      removeEntry: async (name: string) => {
        this.files.delete(prefix + name);
      },
    } as unknown as FileSystemDirectoryHandle;
  }
}

async function takeWithTrack(old = false) {
  const store = new Host(),
    base = store.root();
  const root = await base.getDirectoryHandle("AudioLens-Live", { create: true });
  const take = createTake("take-beef", rate, 1, 1, initial);
  if (old) take.dspHash = legacy.sha256;
  const mix = new Mixer(new WebAssembly.Module(old ? oldBytes : bytes), rate);
  mix.mask = 1;
  const state = new Float64Array(MIX_WORDS);
  expect(capture(mix, state)).toBe(true);
  const writer = new Writer(take);
  await writer.start(root);
  await writer.begin(0, state);
  const left = Float32Array.from({ length: rate }, (_, i) => Math.sin(i / 17) * 0.08);
  const right = Float32Array.from({ length: rate }, (_, i) => -Math.cos(i / 23) * 0.06);
  for (let frame = 0; frame < rate; frame += CAPACITY) {
    const n = Math.min(CAPACITY, rate - frame);
    expect(mix.process([[left.subarray(frame, frame + n), right.subarray(frame, frame + n)]], n)).toBe(true);
    const packet = { ...bufferPacket(), frame, mask: 1, record: true };
    mix.copy(packet, 0, n);
    await writer.push(packet);
  }
  await writer.close();
  return { store, root: base, take };
}

type Output = { frames?: number; files?: File[]; error?: string };
async function runWorker(data: object, emit?: (m: Output) => void) {
  vi.resetModules();
  const messages: Output[] = [];
  const scope = {
    onmessage: vi.fn(),
    postMessage: (message: Output) => {
      messages.push(message);
      emit?.(message);
    },
  };
  vi.stubGlobal("self", scope);
  await import("../../../src/workers/live/replay.worker");
  await scope.onmessage({ data });
  return { messages };
}

it("真实重放 Worker 从分段文件读取并回传进度与 WAV，结果可逐样本回读", async () => {
  const { root, take, store } = await takeWithTrack();
  const output = await runWorker({ bytes, take, dir: root, tap: 4, omit: [] });
  expect(output.messages.map((m) => m.frames).filter((n): n is number => n !== undefined)).toEqual([rate]);
  const file = output.messages.at(-1)!.files![0]!;
  expect(file.size).toBe(44 + rate * 8);
  const wav = Buffer.from(await file.arrayBuffer());
  expect(wav.readUInt32LE(40)).toBe(rate * 8);
  expect(wav.readUInt32LE(24)).toBe(rate);
  const reference = store.files.get("AudioLens-Live/take-beef/tracks/voice/00000000.wav")!;
  expect(wav.equals(Buffer.from(await reference.arrayBuffer()))).toBe(true);
  expect(wav.readFloatLE(48)).toBeCloseTo(-0.06, 5);
});

it.each([3, 6, -1])("拒绝无效重放 tap %i", async (tap) => {
  const { root, take } = await takeWithTrack();
  const output = await runWorker({ bytes, take, dir: root, tap, omit: [] });
  expect(output.messages).toEqual([{ error: "INVALID_PARAM" }]);
});

it("拒绝被修改的 WASM、坏校验段、旧改动索引与不支持的工程版本", async () => {
  const { root, take, store } = await takeWithTrack();
  const changed = new Uint8Array(bytes.slice(0));
  changed[0] = 1;
  await expect(runWorker({ bytes: changed, take, dir: root, tap: 4, omit: [] })).resolves.toMatchObject({
    messages: [{ error: "UNSUPPORTED" }],
  });
  const path = "AudioLens-Live/take-beef/tracks/raw1/00000000.wav";
  const bad = new Uint8Array(await store.files.get(path)!.arrayBuffer());
  bad[44] = 1;
  store.files.set(path, new File([bad], "bad"));
  await expect(runWorker({ bytes, take, dir: root, tap: 4, omit: [] })).resolves.toMatchObject({
    messages: [{ error: "INCOMPLETE_SESSION" }],
  });
  const valid = await takeWithTrack();
  valid.take.events.push({ kind: "patch", channel: 0, frame: "0", values: { level: -12 } });
  await expect(runWorker({ bytes, take: valid.take, dir: valid.root, tap: 4, omit: [0] })).resolves.toMatchObject({
    messages: [{ error: "INCOMPLETE_SESSION" }],
  });
  await expect(runWorker({ bytes, take: { ...take, version: 1 }, dir: root, tap: 4, omit: [] })).resolves.toMatchObject(
    { messages: [{ error: "UNSUPPORTED" }] },
  );
});

it("校验 current 版本后支持第一路原声变声，并拒绝非原声变声请求", async () => {
  const { root, take } = await takeWithTrack();
  expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(current.sha256);
  const output = await runWorker({ bytes, take, dir: root, tap: 0, omit: [], voice: voicePreset("bright") });
  expect(output.messages.at(-1)!.files![0]!.size).toBeGreaterThan(44);
  const invalid = await runWorker({ bytes, take, dir: root, tap: 4, omit: [], voice: voicePreset("bright") });
  expect(invalid.messages).toEqual([{ error: "INVALID_PARAM" }]);
});

it("renderTake 在读取内核期间取消", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (_url: URL, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) return reject(new DOMException("取消", "AbortError"));
          init?.signal?.addEventListener("abort", () => reject(new DOMException("取消", "AbortError")), { once: true });
        }),
    ),
  );
  const { take } = await takeWithTrack();
  const controller = new AbortController();
  const promise = renderTake({ take, dir: undefined, tap: 4, omit: [], signal: controller.signal, progress: vi.fn() });
  controller.abort();
  await expect(promise).rejects.toMatchObject({ name: "AbortError" });
});
