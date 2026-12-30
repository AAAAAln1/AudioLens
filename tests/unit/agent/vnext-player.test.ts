/**
 * S05 试听播放器：同源时钟、互补交叉淡化、暂停恢复不漂移、循环与晚到版本。
 */
import { describe, expect, it } from "vitest";
import {
  createAuditionPlayer,
  type AudioBufferLike,
  type AudioContextLike,
  type BufferSourceLike,
  type GainNodeLike,
  type GainParamLike,
} from "../../../src/core/audio/audition-player";

type GainEvent =
  | { readonly type: "set"; readonly at: number; readonly value: number }
  | { readonly type: "ramp"; readonly at: number; readonly endAt: number; readonly value: number };

class FakeGainParam implements GainParamLike {
  value = 0;
  events: GainEvent[] = [];
  constructor(private readonly clock: () => number) {}
  setValueAtTime(value: number, time: number): void {
    this.events.push({ type: "set", at: time, value });
    if (time <= this.clock() + 1e-9) this.value = value;
  }
  linearRampToValueAtTime(value: number, time: number): void {
    const start = this.clock();
    this.events.push({ type: "ramp", at: start, endAt: time, value });
  }
  cancelScheduledValues(time: number): void {
    this.events = this.events.filter((event) => (event.type === "set" ? event.at : event.endAt) < time - 1e-9);
  }
  /** 计算 t 时刻的线性幅度。 */
  gainAt(t: number): number {
    let value = 0;
    let cursor = -Infinity;
    for (const event of [...this.events].sort((a, b) => a.at - b.at)) {
      if (event.at > t) break;
      if (event.type === "set") {
        value = event.value;
        cursor = event.at;
      } else if (event.type === "ramp") {
        const span = Math.max(1e-9, event.endAt - event.at);
        const progress = Math.max(0, Math.min(1, (t - event.at) / span));
        const start = event.at >= cursor ? value : value;
        value = start + (event.value - start) * progress;
        cursor = event.endAt;
      }
    }
    return value;
  }
}

class FakeGainNode implements GainNodeLike {
  gain: FakeGainParam;
  connected = false;
  constructor(clock: () => number) {
    this.gain = new FakeGainParam(clock);
  }
  connect(): void {
    this.connected = true;
  }
  disconnect(): void {
    this.connected = false;
  }
}

class FakeBuffer implements AudioBufferLike {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  readonly channels: Float32Array[];
  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = Array.from({ length: channels }, () => new Float32Array(length));
  }
  copyToChannel(source: Float32Array, channel: number): void {
    this.channels[channel]?.set(source.subarray(0, this.length));
  }
}

class FakeSource implements BufferSourceLike {
  buffer: AudioBufferLike | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  started: { when: number; offset: number } | null = null;
  stopped = false;
  connected = false;
  connect(): void {
    this.connected = true;
  }
  start(when = 0, offset = 0): void {
    this.started = { when, offset };
  }
  stop(): void {
    this.stopped = true;
  }
  disconnect(): void {
    this.connected = false;
  }
}

function createFakeContext() {
  let currentTime = 0;
  const gains: FakeGainNode[] = [];
  const sources: FakeSource[] = [];
  let resumeResult: (() => Promise<void>) | null = null;
  const ctx: AudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    sampleRate: 48000,
    destination: {},
    createGain: () => {
      const node = new FakeGainNode(() => currentTime);
      gains.push(node);
      return node;
    },
    createBuffer: (channels, length, sampleRate) => new FakeBuffer(channels, length, sampleRate),
    createBufferSource: () => {
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    resume: () => (resumeResult ? resumeResult() : Promise.resolve()),
  };
  return {
    ctx,
    gains,
    sources,
    advance(seconds: number) {
      currentTime += seconds;
    },
    now: () => currentTime,
    setResume(handler: (() => Promise<void>) | null) {
      resumeResult = handler;
    },
  };
}

const RATE = 48000;

function tone(seconds: number, amplitude = 0.2): Float32Array {
  const arrays = [new Float32Array(Math.round(seconds * RATE)), new Float32Array(Math.round(seconds * RATE))];
  for (let index = 0; index < arrays[0]!.length; index += 1) {
    arrays[0]![index] = amplitude * Math.sin((index / RATE) * 2 * Math.PI * 220);
    arrays[1]![index] = amplitude * Math.sin((index / RATE) * 2 * Math.PI * 220);
  }
  return arrays[0]!;
}

function setup() {
  const fake = createFakeContext();
  const player = createAuditionPlayer({ context: fake.ctx, crossfadeMs: 15 });
  const dry = [tone(1), tone(1)];
  const v1 = [tone(1, 0.25), tone(1, 0.25)];
  const v2 = [tone(1, 0.3), tone(1, 0.3)];
  player.loadTrack({ id: "original", samples: dry, sampleRate: RATE, monitorGainDb: 0 });
  player.loadTrack({ id: "v1", samples: v1, sampleRate: RATE, monitorGainDb: -6 });
  player.loadTrack({ id: "v2", samples: v2, sampleRate: RATE, monitorGainDb: -3 });
  return { fake, player };
}

describe("S05 播放器与同位置切换", () => {
  it("播放从指定样本位置同步启动，所有版本共用同一时钟与源坐标", async () => {
    const { fake, player } = setup();
    const result = await player.play({ startSample: 4800, loop: false });
    expect(result.ok).toBe(true);
    expect(fake.sources).toHaveLength(3);
    for (const source of fake.sources) {
      expect(source.started?.offset).toBeCloseTo(4800 / RATE, 6);
      expect(source.loop).toBe(false);
    }
    // 仅当前激活的原声有监听增益，其余静音。
    const originalGain = fake.gains[0]!.gain.gainAt(0);
    expect(originalGain).toBeCloseTo(1, 6);
    expect(fake.gains[1]!.gain.gainAt(0)).toBe(0);
    fake.advance(0.5);
    expect(player.positionSamples()).toBe(4800 + Math.round(0.5 * RATE));
  });

  it("切换版本使用 15 ms 互补线性交叉淡化，交叉和不超过 1，且同一时刻只有一版可听", async () => {
    const { fake, player } = setup();
    await player.play({ startSample: 0 });
    player.setActive("v1");
    const now = fake.now();
    const v1Gain = fake.gains[1]!.gain;
    const originalGain = fake.gains[0]!.gain;
    expect(v1Gain.gainAt(now + 0.015)).toBeCloseTo(10 ** (-6 / 20), 6);
    expect(originalGain.gainAt(now + 0.015)).toBe(0);
    for (const progress of [0.25, 0.5, 0.75]) {
      const t = now + 0.015 * progress;
      const sum = v1Gain.gainAt(t) + originalGain.gainAt(t);
      expect(sum).toBeLessThanOrEqual(1 + 1e-9);
    }
    expect(fake.sources.filter((source) => !source.stopped)).toHaveLength(3);
    expect(player.activeId).toBe("v1");
  });

  it("连续快速切换 30 次不新增声源、不重复播放，最终只有目标版本可听", async () => {
    const { fake, player } = setup();
    await player.play({ startSample: 0 });
    const sourceCount = fake.sources.length;
    for (let index = 0; index < 30; index += 1) {
      player.setActive(index % 2 === 0 ? "v2" : "v1");
      fake.advance(0.003);
    }
    player.setActive("v2");
    fake.advance(0.02);
    expect(fake.sources).toHaveLength(sourceCount);
    const now = fake.now();
    expect(fake.gains[2]!.gain.gainAt(now)).toBeCloseTo(10 ** (-3 / 20), 3);
    expect(fake.gains[0]!.gain.gainAt(now)).toBe(0);
    expect(fake.gains[1]!.gain.gainAt(now)).toBe(0);
  });

  it("暂停与恢复不漂移，暂停期间时钟前进也不移动位置", async () => {
    const { fake, player } = setup();
    await player.play({ startSample: 0 });
    fake.advance(0.25);
    const before = player.positionSamples();
    player.pause();
    expect(fake.sources.every((source) => source.stopped)).toBe(true);
    fake.advance(2.0);
    expect(player.positionSamples()).toBe(before);
    await player.play();
    const restarted = fake.sources.slice(-3);
    expect(restarted[0]?.started?.offset).toBeCloseTo(before / RATE, 4);
    fake.advance(0.1);
    expect(player.positionSamples()).toBe(before + Math.round(0.1 * RATE));
  });

  it("循环与定位保持源坐标连续；浏览器阻止自动播放时返回 blocked", async () => {
    const { fake, player } = setup();
    await player.play({ startSample: Math.round(0.8 * RATE), loop: true });
    fake.advance(0.5);
    expect(player.positionSamples()).toBe(Math.round(0.3 * RATE));
    player.seek(Math.round(0.1 * RATE));
    expect(player.positionSamples()).toBe(Math.round(0.1 * RATE));
    expect(fake.sources.at(-1)?.started?.offset).toBeCloseTo(0.1, 4);
    player.pause();
    fake.setResume(() => Promise.reject(new Error("blocked")));
    const blocked = await player.play();
    expect(blocked).toEqual({ ok: false, blocked: true });
  });

  it("第二版晚到：从当前位置静音接入并提示统一重听，不自动抢占", async () => {
    const fake = createFakeContext();
    const player = createAuditionPlayer({ context: fake.ctx });
    player.loadTrack({ id: "original", samples: [tone(1), tone(1)], sampleRate: RATE, monitorGainDb: 0 });
    await player.play({ startSample: 0 });
    fake.advance(0.4);
    player.loadTrack({ id: "v1", samples: [tone(1, 0.3), tone(1, 0.3)], sampleRate: RATE, monitorGainDb: -4 });
    expect(player.activeId).toBe("original");
    expect(player.snapshot().lateArrivalNotice).toContain("统一重听");
    const late = fake.sources.at(-1)!;
    expect(late.started?.offset).toBeCloseTo(0.4, 3);
    expect(fake.gains[1]!.gain.gainAt(fake.now())).toBe(0);
    player.setActive("v1");
    fake.advance(0.02);
    expect(fake.gains[1]!.gain.gainAt(fake.now())).toBeCloseTo(10 ** (-4 / 20), 3);
    player.dispose();
    expect(fake.sources.every((source) => source.stopped)).toBe(true);
    expect(player.trackCount()).toBe(0);
  });
});
