// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openNativeTake } from "../../../src/app/live/nativeTake";
import { header } from "../../../src/core/live/segments";

const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const signal = new AbortController().signal;
const id = "take-abc";
const origin = 9007199254740993n;
const mixPath = "tracks/mix/00000001.wav";

function fixture({
  capture = true,
  rate = 48000,
  lengths = [16, 508, 516],
  pause = true,
  level = 0.25,
  inputAt = (pause ? lengths[0]! : 0) + 500,
  mixAt = inputAt,
} = {}) {
  const files = new Map<string, File>();
  const store = (name: string, data: BlobPart) => files.set(name, new File([data], name));
  function directory(prefix: string): FileSystemDirectoryHandle {
    return {
      name: id,
      async getDirectoryHandle(name: string) {
        return directory(`${prefix}${name}/`);
      },
      async getFileHandle(name: string) {
        const entry = files.get(prefix + name);
        if (!entry) throw new DOMException("missing", "NotFoundError");
        return { getFile: async () => entry };
      },
    } as FileSystemDirectoryHandle;
  }
  const total = lengths.reduce((sum, n) => sum + n, 0);
  function track(name: string, tap: number, physical = false) {
    const latencyFrames = tap === 5 ? 16 : tap === 0 && !physical ? 4 : 0;
    let start = 0;
    const segments = lengths.map((n, index) => {
      const bytes = new Uint8Array(44 + n * 8);
      bytes.set(new Uint8Array(header(rate, n)));
      const pcm = new Float32Array(bytes.buffer, 44);
      // 脉冲按各轨延迟写入。物理轨即使同采样率也不能被选中。
      const pulse = (tap === 5 ? mixAt : inputAt) + latencyFrames - start;
      if (physical) pcm.fill(10);
      else if (pulse >= 0 && pulse < n) {
        pcm[pulse * 2] = tap === 5 ? level * 2 : level;
        pcm[pulse * 2 + 1] = -pcm[pulse * 2]! / 2;
      }
      store(`tracks/${name}/${String(index).padStart(8, "0")}.wav`, bytes);
      const part = {
        index,
        frame: String(origin + BigInt(start)),
        sessionFrame: String(start),
        n,
        bytes: bytes.length,
        committed: true,
        sha256: hash(bytes),
      };
      start += n;
      return part;
    });
    return {
      id: name,
      tap,
      channelMap: ["L", "R"],
      sampleRate: rate,
      epoch: 1,
      latencyFrames,
      startFrame: String(origin),
      frameCount: String(total),
      segments,
      journal: [],
    };
  }
  const row = (kind: string, at: number) =>
    JSON.stringify({ kind, frame: String(origin + BigInt(at)), sessionFrame: String(at), data: null }) + "\n";
  const log = (name: string, text: string) => {
    store(`${name}.ndjson`, text);
    return { bytes: Buffer.byteLength(text), sha256: hash(text) };
  };
  const boundary = pause ? row("pause", lengths[0]!) + row("resume", lengths[0]!) : "";
  const index = {
    format: `audiolens-native-${capture ? "source" : "pcm"}-v1`,
    replayable: false,
    id,
    rate,
    epoch: 1,
    status: "complete",
    failure: null,
    frames: String(total),
    sourceEnd: String(origin + BigInt(total)),
    missingFrames: "0",
    tracks: capture
      ? [track("aligned1", 0), track("voice", 4), track("mix", 5)]
      : ["raw1", "raw2", "raw3", "raw4", "voice", "mix"].map((name, tap) => track(name, tap)),
    ...(capture ? { source: track("raw1", 0, true) } : {}),
    events: log("events", row("record", 0) + boundary + row("stop", total)),
    markers: log("markers", ""),
  };
  const text = JSON.stringify({ ...index, indexSha256: hash(JSON.stringify(index)) });
  store("session.json", text);
  store("recovery.json", text);
  const tracks = index.source ? [...index.tracks, index.source] : index.tracks;
  store("checksums.json", JSON.stringify(tracks.map((t) => ({ id: t.id, sha256: t.segments.map((s) => s.sha256) }))));
  return { files, store, open: () => openNativeTake(directory(""), signal) };
}

describe("原生录音离线 A/B 对比", () => {
  it.each([44100, 48000, 96000])("%i Hz 同帧暂停后跨文件对齐，保留声道、音量和能量差", async (rate) => {
    const view = await fixture({ rate, capture: rate !== 44100 }).open();
    const wav = await view.compare!(signal);
    expect(wav.type).toBe("audio/wav");
    const bytes = await wav.arrayBuffer();
    const n = 1024 - 16;
    expect(bytes.slice(0, 44)).toEqual(header(rate, n * 2 + rate / 2));
    const pcm = new Float32Array(bytes, 44);
    const a = pcm.subarray(0, n * 2);
    const b = pcm.subarray(n * 2 + rate);
    expect([...a.slice(1000, 1002)]).toEqual([0.25, -0.125]);
    expect([...b.slice(1000, 1002)]).toEqual([0.5, -0.25]);
    expect(pcm.subarray(n * 2, n * 2 + rate).every((v) => v === 0)).toBe(true);
    const energy = (samples: Float32Array) => samples.reduce((sum, v) => sum + v * v, 0);
    expect(energy(b)).toBe(4 * energy(a));
  });

  it("每段最多六秒，过峰时共用衰减且素材不变", async () => {
    const rate = 44100;
    const f = fixture({ rate, lengths: [rate * 6 + 128], pause: false, level: 1 });
    const view = await f.open();
    const wav = await view.compare!(signal);
    expect(wav.size).toBe(44 + rate * 12.5 * 8);
    const pcm = new Float32Array(await wav.arrayBuffer(), 44);
    expect(pcm[1000]).toBeCloseTo(0.45);
    expect(pcm[rate * 13 + 1000]).toBeCloseTo(0.9);
    const source = await f.files.get("tracks/mix/00000000.wav")!.arrayBuffer();
    expect(new Float32Array(source, 44)[1032]).toBe(2);
  });

  it("跨六秒静音和文件边界后保留四分之一秒起音余量，两轨延迟对齐", async () => {
    const rate = 44100;
    const inputAt = rate * 7;
    const view = await fixture({ rate, lengths: [rate * 6, rate + 8, rate * 6], pause: false, inputAt }).open();
    const wav = await view.compare!(signal);
    expect(wav.size).toBe(44 + rate * 12.5 * 8);
    const pcm = new Float32Array(await wav.arrayBuffer(), 44);
    expect(pcm[rate / 2]).toBe(0.25);
    expect(pcm[rate * 13 + rate / 2]).toBe(0.5);
  });

  it("跳过暂停前的长静音，恢复后的短片段不能向前跨越暂停", async () => {
    const rate = 48000;
    const view = await fixture({ rate, lengths: [rate * 7, 1024] }).open();
    const wav = await view.compare!(signal);
    const frames = 1024 - 16;
    expect(wav.size).toBe(44 + (frames * 2 + rate / 2) * 8);
    const pcm = new Float32Array(await wav.arrayBuffer(), 44);
    expect(pcm[1000]).toBe(0.25);
    expect(pcm[frames * 2 + rate + 1000]).toBe(0.5);
  });

  it("输入静音且仅混音有声时按混音定位，忽略独立采集轨", async () => {
    const rate = 48000;
    const view = await fixture({ rate, lengths: [rate * 7, 1024], inputAt: Infinity, mixAt: rate * 7 + 500 }).open();
    const wav = await view.compare!(signal);
    const pcm = new Float32Array(await wav.arrayBuffer(), 44);
    const b = (1024 - 16) * 2 + rate;
    expect(pcm.subarray(0, b).every((v) => v === 0)).toBe(true);
    expect(pcm[b + 1000]).toBe(0.5);
  });

  it("输入有声时优先于更早出现的混音", async () => {
    const view = await fixture({ lengths: [48000, 1024], mixAt: 500 }).open();
    const pcm = new Float32Array(await (await view.compare!(signal)).arrayBuffer(), 44);
    expect(pcm[1000]).toBe(0.25);
    expect(pcm.subarray((1024 - 16) * 2).every((v) => v === 0)).toBe(true);
  });

  it("暂停前落在延迟补偿范围外的输入脉冲不遮挡恢复后的混音", async () => {
    const view = await fixture({ lengths: [48000, 1024], inputAt: 47990, mixAt: 48500 }).open();
    const pcm = new Float32Array(await (await view.compare!(signal)).arrayBuffer(), 44);
    expect(pcm[(1024 - 16) * 2 + 48000 + 1000]).toBe(0.5);
  });

  it("图时钟两轨全静音时保留真实静音", async () => {
    const view = await fixture({ level: 0 }).open();
    const wav = await view.compare!(signal);
    expect(new Float32Array(await wav.arrayBuffer(), 44).every((v) => v === 0)).toBe(true);
  });

  it("暂停两侧各自不足补偿延迟时不提供对比", async () => {
    expect((await fixture({ lengths: [16, 16] }).open()).compare).toBeUndefined();
  });

  it.each(["checksums.json", "fault.json", "recovery.json"])("%s 异常时不提供对比", async (name) => {
    const f = fixture();
    f.store(name, "bad");
    expect((await f.open()).compare).toBeUndefined();
  });

  it("打开后复验选中分段，拒绝等长调包", async () => {
    const f = fixture();
    const view = await f.open();
    const bytes = new Uint8Array(await f.files.get(mixPath)!.arrayBuffer());
    bytes[44] = 1;
    f.store(mixPath, bytes);
    await expect(view.compare!(signal)).rejects.toThrow("INCOMPLETE_SESSION");
  });

  it("对比前和读取中均可取消", async () => {
    const view = await fixture().open();
    const controller = new AbortController();
    const pending = view.compare!(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(view.compare!(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
