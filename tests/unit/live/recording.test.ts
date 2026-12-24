import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { bufferPacket, CAPACITY, Mixer } from "../../../src/core/live/mix";
import { defaults } from "../../../src/core/live/parameters";
import { prepare } from "../../../src/core/live/kernel";
import { MIX_WORDS, capture } from "../../../src/core/live/snapshot";
import { assertTake, createTake, header, type Take } from "../../../src/core/live/segments";
import { rerender } from "../../../src/core/live/replay";
import { exportProject, listTakes, readState, reopen, Writer } from "../../../src/workers/live/store";

// 此测试卷仅模拟文件系统的 close 提交语义。真实 OPFS 另由浏览器脚本验证。
class Volume {
  readonly data = new Map<string, File>();
  private folders = new Set<string>();
  fail = "";
  dir(prefix = ""): FileSystemDirectoryHandle {
    const data = this.data,
      folders = this.folders;
    const missing = () => {
      throw new DOMException("未找到", "NotFoundError");
    };
    return {
      async *keys() {
        for (const key of folders)
          if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/")) yield key.slice(prefix.length);
      },
      getDirectoryHandle: async (name: string, options?: FileSystemGetDirectoryOptions) => {
        const path = prefix + name;
        if (options?.create) folders.add(path);
        if (!folders.has(path)) missing();
        return this.dir(path + "/");
      },
      getFileHandle: async (name: string, options?: FileSystemGetFileOptions) => {
        const path = prefix + name;
        if (!options?.create && !data.has(path)) missing();
        return {
          getFile: async () => data.get(path) ?? missing(),
          createWritable: async () => {
            let next: File;
            return {
              write: async (value: Blob | string) => {
                next = new File([value], name);
              },
              close: async () => {
                if (this.fail === name) throw new DOMException(name, "QuotaExceededError");
                data.set(path, next);
              },
              abort: async () => undefined,
            };
          },
        };
      },
      removeEntry: async (name: string) => data.delete(prefix + name),
    } as unknown as FileSystemDirectoryHandle;
  }
}
const rate = 44100;
const wasm = new WebAssembly.Module(readFileSync("src/workers/live/audiolens_live.wasm"));
function state(mix: Mixer) {
  const values = new Float64Array(MIX_WORDS);
  expect(capture(mix, values)).toBe(true);
  return values;
}
async function setup(mask = 15) {
  const store = new Volume(),
    root = store.dir(),
    mix = new Mixer(wasm, rate);
  mix.mask = mask;
  const take = createTake("take-abc", rate, mask, 2, Array.from({ length: 4 }, defaults));
  const writer = new Writer(take),
    packet = bufferPacket();
  await writer.start(root);
  packet.mask = mask;
  packet.record = true;
  packet.frame = 123;
  await writer.begin(packet.frame, state(mix));
  async function feed(count: number) {
    while (count) {
      packet.n = Math.min(count, 1537);
      for (let c = 0; c < 12; c++)
        packet.block.fill(c % 2 ? -1.25 : 0.125 * (c + 1), c * CAPACITY, c * CAPACITY + packet.n);
      await writer.push(packet);
      packet.frame += packet.n;
      count -= packet.n;
    }
  }
  async function render(data: Float32Array[][], n: number) {
    expect(mix.process(data, n)).toBe(true);
    packet.n = 0;
    mix.copy(packet, 0, n);
    await writer.push(packet);
    packet.frame += n;
  }
  return { store, root, take, writer, mix, feed, packet, render };
}
describe("录音索引与只读重放", () => {
  it("六轨任意回调跨越 60 秒，封段无多帧，超量程值及跨段切片无损", async () => {
    const { store, root, writer, take, feed } = await setup();
    await feed(60 * rate + 37);
    await writer.close();
    expect(take.status).toBe("complete");
    expect(take.tracks).toHaveLength(6);
    expect([...store.data.keys()].some((k) => k.endsWith(".part"))).toBe(false);
    for (const [tap, t] of take.tracks.entries()) {
      expect(t.segments.map((s) => s.n)).toEqual([60 * rate, 37]);
      expect(t.segments.map((s) => s.sessionFrame)).toEqual(["0", String(60 * rate)]);
      expect(t.segments.map((s) => s.frame)).toEqual(["123", String(123 + 60 * rate)]);
      for (const seg of t.segments) {
        const name = String(seg.index).padStart(8, "0") + ".wav";
        const b = Buffer.from(await store.data.get(`take-abc/tracks/${t.id}/${name}`)!.arrayBuffer());
        expect(b.readUInt32LE(40)).toBe(seg.n * 8);
        expect(b.readUInt32LE(4) + 8).toBe(b.length);
        expect(createHash("sha256").update(b).digest("hex")).toBe(seg.sha256);
      }
      const src = await reopen(root, take, tap);
      const [l, r] = await src.read(60 * rate - 3, 42);
      expect(l).toEqual(new Float32Array(40).fill(0.125 * (2 * tap + 1)));
      expect(r).toEqual(new Float32Array(40).fill(-1.25));
      expect(src.volumes(60 * rate * 8).map((f) => f.size)).toEqual([44 + 60 * rate * 8, 44 + 37 * 8]);
      src.dispose();
      expect(await src.read(0, 1)).toEqual([]);
    }
    expect(() => header(48000, 2 ** 29)).toThrow("INVALID_PARAM");
  });
  it.each(["session.json", "00000000.wav.1.part", "00000000.wav", "checksums.json"])(
    "中断 %s 不丢上一份已提交音频",
    async (name) => {
      const { store, root, writer, feed } = await setup(1);
      await feed(rate + 13);
      store.fail = name;
      await expect(writer.close()).rejects.toMatchObject({ name: "QuotaExceededError" });
      const found = await listTakes(root);
      expect(found.damaged).toEqual([]);
      expect(found.takes[0]?.status).toBe("incomplete");
      const src = await reopen(root, found.takes[0]!, 0);
      expect(src.meta.totalSamples).toBe(["session.json", "00000000.wav.1.part"].includes(name) ? rate : rate + 13);
      expect((await src.read(rate - 1, 1))[1]?.[0]).toBe(-1.25);
    },
  );
  it("六轨从非零状态重放，暂停、改参、紧急静音均与实际图逐样本一致，禁用一次改动只改变副本", async () => {
    const { root, take, writer, mix, packet, render } = await setup();
    const data = [317, 613, 997, 1511].map((f) => [
      Float32Array.from({ length: CAPACITY }, (_, i) => Math.sin((2 * Math.PI * i * f) / rate) * 0.12),
    ]);
    const run = (n: number) => render(data, n);
    await run(513);
    const next = { noise: 6, compOn: 1, speech: 4, auto: 1 };
    mix.set(0, prepare({ ...defaults(), ...next }, rate));
    take.events.push({ kind: "patch", frame: String(packet.frame), channel: 0, values: next });
    await run(215);
    await writer.boundary("pause", packet.frame);
    mix.process(data, 98);
    packet.frame += 98;
    await writer.begin(packet.frame, state(mix));
    await run(1024);
    for (const muted of [true, false]) {
      mix.emergency(muted);
      take.events.push({ kind: "emergency", muted, frame: String(packet.frame), channel: -1 });
      await run(250);
    }
    mix.set(1, prepare({ ...defaults(), level: -12 }, rate));
    const omit = take.events.length;
    take.events.push({ kind: "patch", frame: String(packet.frame), channel: 1, values: { level: -12 } });
    await run(1024);
    await writer.close();
    const initial = JSON.stringify(take);
    const inputs = {
      dry: (i: number) => {
        expect(i).toBeLessThan(4);
        return reopen(root, take, i);
      },
      state: (i: number) => readState(root, take, i),
    };
    for (const tap of [4, 5]) {
      const reference = await reopen(root, take, tap),
        replay = await rerender(take, wasm, inputs, tap);
      expect(await replay.read(0, 4000)).toEqual(await reference.read(0, 4000));
      if (tap === 5)
        expect(await (await rerender(take, wasm, inputs, tap, [omit])).read(0, 4000)).not.toEqual(
          await reference.read(0, 4000),
        );
    }
    expect(JSON.stringify(take)).toBe(initial);
    const dest = new Volume().dir();
    const copy = await exportProject(root, take, dest);
    expect((await listTakes(dest)).takes).toEqual([copy]);
    expect(copy.id).not.toBe(take.id);
  });
  it("取消暂停前的 -24 dB 后按有效帧连续重放，暂停期的标记音不能进入快照或混音", async () => {
    const { root, take, writer, mix, packet, render } = await setup(1);
    const marker = 0.3125;
    const signal = [[new Float32Array(1024).fill(0.125)]];
    const run = () => render(signal, 1024);
    await run();
    const values = { "input.gainDb": -24 };
    writer.control({ kind: "patch", frame: String(packet.frame), channel: 0, values });
    expect(mix.set(0, prepare({ ...defaults(), ...values }, rate))).toBe(true);
    await run();
    await writer.boundary("pause", packet.frame);
    expect(mix.process([[new Float32Array(512).fill(marker)]], 512)).toBe(true);
    packet.frame += 512;
    const queued = mix.strips[0]!.delay[0]!;
    expect(queued).toBeCloseTo(marker * 10 ** (-24 / 20), 6);
    const resumed = state(mix);
    expect(resumed.includes(queued)).toBe(false);
    await writer.begin(packet.frame, resumed);
    await run();
    await writer.close();
    const before = JSON.stringify(take);
    const inputs = {
      dry: (i: number) => reopen(root, take, i),
      state: (i: number) => readState(root, take, i),
    };
    for (const tap of [4, 5]) {
      const reference = await reopen(root, take, tap);
      const replay = await rerender(take, wasm, inputs, tap);
      expect(await replay.read(0, 3072)).toEqual(await reference.read(0, 3072));
      const edited = await rerender(
        take,
        wasm,
        {
          ...inputs,
          state: (i) => {
            expect(i).toBe(0);
            return inputs.state(i);
          },
        },
        tap,
        [1],
      );
      for (const channel of await edited.read(2048, 1024)) expect(channel).toEqual(new Float32Array(1024).fill(0.125));
      if (tap === 5) expect((await reference.read(2048, 64))[0]).toEqual(new Float32Array(64));
      reference.dispose();
      replay.dispose();
      edited.dispose();
    }
    expect(JSON.stringify(take)).toBe(before);
  });
  it("取消补丁后即使参数重新相同也不读原快照，暂停中的改参和紧急静音在拼接点生效", async () => {
    const { root, take, writer, mix, packet, render } = await setup(1);
    const signal = [[new Float32Array(1024).fill(0.125)]];
    const patch = (db: number) => {
      const values = { "input.gainDb": db };
      writer.control({ kind: "patch", frame: String(packet.frame), channel: 0, values });
      expect(mix.set(0, prepare({ ...defaults(), ...values }, rate))).toBe(true);
    };
    const run = () => render(signal, 1024);
    await run();
    patch(-24);
    await run();
    patch(0);
    for (const muted of [true, false]) {
      await writer.boundary("pause", packet.frame);
      packet.frame += 500;
      if (!muted) patch(-6);
      writer.control({ kind: "emergency", frame: String(packet.frame), channel: -1, muted });
      mix.emergency(muted);
      await writer.begin(packet.frame, state(mix));
      await run();
    }
    await writer.close();
    const edited = await rerender(
      take,
      wasm,
      {
        dry: (i) => reopen(root, take, i),
        state: (i) => {
          expect(i).toBe(0);
          return readState(root, take, i);
        },
      },
      5,
      [1],
    );
    for (const channel of await edited.read(2048, 1024)) expect(channel).toEqual(new Float32Array(1024));
    for (const channel of await edited.read(4095, 1)) expect(channel[0]).toBeCloseTo(0.125 * 10 ** (-6 / 20), 6);
    edited.dispose();
  });
  it("暂停于 198 后拒绝倒退的停止、恢复和控制事件，失败关闭仍可回读 75 帧", async () => {
    const { root, take, writer, mix, feed } = await setup(1);
    await feed(75);
    await writer.boundary("pause", 198);
    const before = structuredClone(take);
    await expect(writer.boundary("stop", 197)).rejects.toThrow("INCOMPLETE_SESSION");
    await expect(writer.begin(197, state(mix))).rejects.toThrow("INCOMPLETE_SESSION");
    expect(() => writer.control({ kind: "emergency", frame: "197", channel: -1, muted: true })).toThrow();
    expect(take).toEqual(before);
    await writer.close(true);
    expect(await listTakes(root)).toEqual({ takes: [take], damaged: [] });
    expect(take.status).toBe("incomplete");
    expect((await reopen(root, take, 0)).meta.totalSamples).toBe(75);
  });
  it("全局事件只能使用 -1 通道，暂停中同帧控制和停止合法", async () => {
    const { take, writer, feed } = await setup(1);
    await feed(75);
    await writer.boundary("pause", 198);
    const event = { kind: "emergency", frame: "198", channel: -1, muted: true };
    expect(() => writer.control({ ...event, channel: 0 })).toThrow();
    writer.control(event);
    await writer.boundary("stop", 198);
    await expect(writer.boundary("stop", 198)).rejects.toThrow();
    await writer.close();
    expect(take.status).toBe("complete");
    for (const [i] of take.events.entries()) {
      const bad = structuredClone(take);
      bad.events[i]!.channel = 0;
      expect(() => assertTake(bad)).toThrow("INCOMPLETE_SESSION");
    }
  });
  it("损坏索引、首帧、日志和同长度数据均不能标为完成", async () => {
    const { store, root, take, writer, feed } = await setup(1);
    await feed(75);
    await writer.close();
    for (const change of [
      (t: Take) => {
        t.tracks[0]!.segments[0]!.index = 1;
      },
      (t: Take) => {
        t.tracks[0]!.segments[0]!.committed = false as unknown as true;
      },
      (t: Take) => {
        t.tracks[0]!.segments[0]!.sessionFrame = "1";
      },
      (t: Take) => {
        t.tracks[1]!.segments[0]!.frame = "1";
      },
      (t: Take) => {
        t.events[1]!.frame = "196";
      },
      (t: Take) => {
        t.tracks[0]!.id = "../raw";
      },
      (t: Take) => {
        t.gaps = [{ frame: "10", n: 1 }];
      },
      (t: Take) => {
        t.frames = "075";
      },
      (t: Take) => {
        t.initial[0]!.level = 40;
      },
    ]) {
      const t = structuredClone(take);
      change(t);
      expect(() => assertTake(t)).toThrow();
    }
    for (const [key, file] of store.data) {
      if (file.size === 0) continue;
      const data = new Uint8Array(await file.arrayBuffer());
      data[0] = data[0]! ^ 1;
      store.data.set(key, new File([data], file.name));
      expect((await listTakes(root)).damaged).toEqual([take.id]);
      store.data.set(key, file);
    }
  });
  it.each([0, 13])("跨整秒的真实序号缺口保留已接收的尾部 %i 帧", async (tail) => {
    const { root, packet, writer, feed, take } = await setup(1);
    await feed(rate + tail);
    const gap = packet.frame;
    packet.frame += 128;
    await expect(feed(1)).rejects.toThrow("INCOMPLETE_SESSION");
    await writer.close(true);
    expect(take.gaps).toEqual([{ frame: String(gap), n: 128 }]);
    expect(take.status).toBe("incomplete");
    expect(await listTakes(root)).toEqual({ takes: [take], damaged: [] });
    for (const track of take.tracks) {
      const source = await reopen(root, take, track.tap);
      expect(source.meta.totalSamples).toBe(rate + tail);
      expect((await source.read(rate - 1, 128))[1]).toEqual(new Float32Array(tail + 1).fill(-1.25));
      source.dispose();
    }
  });
});
