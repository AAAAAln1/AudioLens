import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebGraph } from "../../../src/app/live/graph";
import { calibrate } from "../../../src/app/live/output";
import { LiveSession } from "../../../src/app/live/session";
import { CAPACITY, type Packet } from "../../../src/core/live/mix";
import { defaults, type Patch } from "../../../src/core/live/parameters";

const rate = 48000;
const frames = 1200; // 25 ms，恰好触发一次 Worklet 数据包投递
const binary = readFileSync("src/workers/live/audiolens_live.wasm");
const sink = "test-headphones";

// 只替代宿主投递和调度。控制消息按值复制，PCM 缓冲区按生产路径转移所有权。
class Port {
  peer!: Port;
  onmessage?: (event: { data: unknown; ports: Port[] }) => void;
  postMessage(data: unknown, transfer: (ArrayBuffer | Port)[] = []) {
    const ports = transfer.filter((item): item is Port => item instanceof Port);
    const buffers = transfer.filter((item): item is ArrayBuffer => item instanceof ArrayBuffer);
    this.peer.onmessage!({ data: structuredClone(data, { transfer: buffers }), ports });
  }
  close() {}
}

class Channel {
  port1 = new Port();
  port2 = new Port();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

class HostProcessor {
  port = new Channel().port1;
}
type Options = { processorOptions: { module: WebAssembly.Module } };
type Processor = HostProcessor & { process(input: Float32Array[][], output: Float32Array[][]): boolean };
let Registered: new (options: Options) => Processor;

beforeAll(async () => {
  vi.stubGlobal("AudioWorkletProcessor", HostProcessor);
  vi.stubGlobal("registerProcessor", (name: string, ctor: typeof Registered) => {
    expect(name).toBe("audiolens-live");
    Registered = ctor;
  });
  try {
    await import("../../../src/workers/live/processor");
  } finally {
    vi.unstubAllGlobals();
  }
});
afterEach(() => vi.unstubAllGlobals());

function tone(hz: number, offset: number) {
  return Float32Array.from({ length: frames }, (_, i) => 0.05 * Math.cos((2 * Math.PI * hz * (offset + i)) / rate));
}

async function open(left = 1000, right = 8000) {
  let processor: Processor;
  let frame = 0;
  const packets: Packet[] = [];
  const context = {
    sampleRate: rate,
    sinkId: sink,
    audioWorklet: { addModule: vi.fn() },
    resume: vi.fn(),
    close: vi.fn(),
    destination: {},
  };
  function render() {
    const input = [tone(left, frame), tone(right, frame)];
    const output = [new Float32Array(frames), new Float32Array(frames)];
    if (!processor.process([input, [], [], []], [output])) throw Error("Worklet stopped");
    frame += frames;
    return output;
  }

  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("sampleRate", rate);
  vi.stubGlobal("MessageChannel", Channel);
  vi.stubGlobal("fetch", async () => new Response(binary));
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        return context;
      }
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port: Port;
      constructor(ctx: unknown, name: string, options: Options) {
        expect(ctx).toBe(context);
        expect(name).toBe("audiolens-live");
        processor = new Registered(options);
        this.port = processor.port.peer;
        const send = this.port.postMessage.bind(this.port);
        this.port.postMessage = (data, transfer) => {
          send(data, transfer);
          if (data !== null) render(); // 回执只能由真实 process 在块边界产生
        };
      }
      connect(destination: unknown) {
        expect(destination).toBe(context.destination);
      }
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "Worker",
    class {
      onmessage!: (event: { data: unknown }) => void;
      postMessage(_: unknown, ports: Port[]) {
        ports[0]!.onmessage = ({ data }) => {
          const message = data as Packet | { kind: string; id: number };
          if ("kind" in message) {
            if (message.kind === "record") this.onmessage({ data: { id: message.id } });
          } else {
            expect(message.type).toBe("pcm");
            packets.push(message);
          }
        };
      }
      terminate() {}
    },
  );
  const graph = new WebGraph(vi.fn(), (code) => {
    throw Error(code);
  });
  await graph.open();
  const session = new LiveSession();
  session.graph = graph;
  session.output = sink;
  await graph.control("set", 0, { ...defaults(), send0: 50, send2: 25 });
  await graph.control("mask", 1);
  await graph.control("monitor", 1);
  session.listening = 1;
  return { graph, session, context, packets, render };
}

function plane(packet: Packet, index: number) {
  return packet.block.subarray(index * CAPACITY, index * CAPACITY + packet.n);
}

function same(actual: Float32Array, expected: Float32Array) {
  expect(actual.length).toBe(expected.length);
  expect(actual.findIndex((v, i) => v !== expected[i])).toBe(-1);
}

function power(samples: Float32Array) {
  return samples.reduce((sum, v) => sum + v * v, 0);
}

async function take(left: number, right: number, edit?: Patch) {
  const { graph, session, packets, render } = await open(left, right);
  if (edit) await calibrate(session, { ...defaults(), ...edit });
  else await graph.control("monitor", 1); // 两条图在同一帧开始录制，无校准对照不发送校准消息
  await graph.control("record", 1);
  const audio = Array.from({ length: 20 }, () => render());
  await graph.control("record", 2);
  const recorded = packets.filter((p) => p.record);
  expect(recorded).toHaveLength(audio.length + 1);
  await graph.close();
  return { audio, recorded };
}

async function verify(edit: Patch, db: number[], left = 1000, right = 8000) {
  const flat = await take(left, right);
  const tuned = await take(left, right, edit);
  for (const [i, p] of flat.recorded.entries()) {
    const q = tuned.recorded[i]!;
    expect(p.frame).toBe((4 + i) * frames);
    expect(q.frame).toBe(p.frame);
    for (const packet of [p, q]) {
      expect(packet.n).toBe(frames);
      expect(packet.skipped).toBe(0);
      expect(packet.mask).toBe(1);
    }
    // 连同启动过渡、处理后人声、节目和录音逐样本比较，耳机只从 Worklet 输出读取。
    same(q.block, p.block);
    for (const [c, hz] of [left, right].entries()) {
      same(plane(p, c), tone(hz, p.frame));
      if (!i) continue;
      // 通道和总线各有 32 帧安全前瞻，两路发送电平不同以识别串线。
      const delayed = tone(hz, p.frame - 64);
      same(flat.audio[i - 1]![c]!, delayed);
      same(
        plane(p, 14 + c),
        delayed.map((x) => x * 0.5),
      );
      same(
        plane(p, 10 + c),
        delayed.map((x) => x * 0.25),
      );
    }
  }
  for (const [c, expected] of db.entries()) {
    const energy = (blocks: Float32Array[][]) => blocks.slice(-10).reduce((sum, b) => sum + power(b[c]!), 0);
    const measured = 10 * Math.log10(energy(tuned.audio) / energy(flat.audio));
    expect(Math.abs(measured - expected), `声道 ${c} 实测 ${measured} dB`).toBeLessThanOrEqual(0.3);
  }
}

describe("W 耳机校准与节目、录音、干轨隔离", () => {
  for (const [i, hz] of [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].entries()) {
    it(`仅 g10.${i} 衰减 ${hz} Hz，远端频率不受明显影响`, async () => {
      await verify({ [`g10.${i}`]: -6 }, [-6, 0], hz, hz < 1000 ? 16000 : 80);
    });
  }
  it("仅预增益，两声道各衰减 6 dB", async () => {
    await verify({ "input.gainDb": -6 }, [-6, -6]);
  });
  it.each([-0.5, 0.5])("仅 pan=%s，单侧幅度减半", async (pan) => {
    await verify({ pan }, pan > 0 ? [-6.02, 0] : [0, -6.02]);
  });

  it("监听关闭及紧急静音期间校准不能出声，解除后清除校准恢复原声", async () => {
    const { graph, render, packets } = await open();
    const patch = { ...defaults(), pan: 1 };
    const silent = () => {
      for (const channel of render()) expect(power(channel)).toBe(0);
    };
    await graph.control("monitor", -1);
    await graph.calibrate(patch);
    silent();
    await graph.control("monitor", 1);
    const active = render();
    expect(power(active[0]!)).toBe(0);
    expect(power(active[1]!)).toBeGreaterThan(0);
    await graph.control("emergency", 1);
    await graph.calibrate({ ...patch, pan: -1 });
    silent();
    const p = packets.at(-1)!;
    for (const index of [10, 11, 14, 15]) expect(power(plane(p, index))).toBe(0);
    same(plane(p, 0), tone(1000, p.frame));
    await graph.control("emergency", 0);
    const resumed = render();
    expect(power(resumed[0]!)).toBeGreaterThan(0);
    expect(power(resumed[1]!)).toBe(0);
    await graph.clearCalibration();
    expect(graph.calibration).toBeNull();
    const restored = render();
    for (const [c, hz] of [1000, 8000].entries()) same(restored[c]!, tone(hz, packets.at(-1)!.frame - 64));
    await graph.close();
  });

  it("缺项、越界、非有限数、非法步长和非校准参数均在发送前拒绝", async () => {
    const { graph, packets, render } = await open();
    const valid = { ...defaults(), pan: 1 };
    await graph.calibrate(valid);
    const count = packets.length;
    await expect(graph.calibrate({ pan: 0 })).rejects.toThrow("INVALID_PARAM");
    for (const edit of [
      { "input.gainDb": 0.1 },
      { "input.gainDb": -25 },
      { "g10.0": 12.1 },
      { "g10.9": NaN },
      { pan: Infinity },
      { pan: -1.01 },
      { pan: 0.001 },
      { "g31.1": -2 },
      { mute: 1 },
      { unknown: 0 },
    ])
      await expect(graph.calibrate({ ...defaults(), ...edit })).rejects.toThrow("INVALID_PARAM");
    expect(packets).toHaveLength(count);
    expect(graph.calibration).toEqual(valid);
    const output = render();
    expect(power(output[0]!)).toBe(0);
    expect(power(output[1]!)).toBeGreaterThan(0);
    await graph.close();
  });

  it("录制和暂停时 Worklet 拒绝重新校准，失败回执保留原参数及声音", async () => {
    const { graph, render } = await open();
    const valid = { ...defaults(), pan: -1 };
    await graph.calibrate(valid);
    for (const status of [1, 0]) {
      await graph.control("record", status);
      await expect(graph.calibrate(defaults())).rejects.toThrow("INVALID_PARAM");
      expect(graph.calibration).toEqual(valid);
      const output = render();
      expect(power(output[0]!)).toBeGreaterThan(0);
      expect(power(output[1]!)).toBe(0);
    }
    await graph.control("record", 2);
    await graph.close();
  });

  it("输出未确认、确认不符或余量不足时拒绝发送", async () => {
    const { graph, session, context, packets } = await open();
    const count = packets.length;
    const patch = { ...defaults(), pan: 1 };
    session.output = context.sinkId = "default";
    await expect(calibrate(session, patch)).rejects.toThrow("DEVICE_BUSY");
    session.output = sink;
    await expect(calibrate(session, patch)).rejects.toThrow("DEVICE_LOST");
    context.sinkId = sink;
    await expect(calibrate(session, { ...defaults(), "g10.5": 3 })).rejects.toThrow("OVERLOAD");
    expect(graph.calibration).toBeNull();
    expect(packets).toHaveLength(count);
    await graph.close();
  });

  it("回执到达时实际输出已改变，拒绝并关闭监听、清除校准", async () => {
    const { session, graph, context, render } = await open();
    const pending = calibrate(session, { ...defaults(), pan: 1 });
    context.sinkId = "other-output";
    await expect(pending).rejects.toThrow("DEVICE_LOST");
    expect(graph.calibration).toBeNull();
    expect(session.listening).toBe(-1);
    for (const channel of render()) expect(power(channel)).toBe(0);
    await graph.close();
  });
});
