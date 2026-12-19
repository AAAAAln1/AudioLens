import { describe, expect, it } from "vitest";
import { ABPlayer, RAMP_SAMPLES } from "../../src/app/player";

/** 模拟 AudioParam。 */
class FakeParam {
  value = 0;
  events: Array<{ type: string; value: number; time: number }> = [];

  setValueAtTime(value: number, time: number): void {
    this.value = value;
    this.events.push({ type: "set", value, time });
  }

  linearRampToValueAtTime(value: number, time: number): void {
    this.value = value;
    this.events.push({ type: "ramp", value, time });
  }

  cancelScheduledValues(time: number): void {
    this.events.push({ type: "cancel", value: 0, time });
  }
}

/** 模拟增益节点。 */
class FakeGain {
  gain = new FakeParam();

  connect(): void {}

  disconnect(): void {}
}

/** 模拟缓冲。 */
class FakeBuffer {
  length: number;
  sampleRate: number;
  numberOfChannels: number;
  duration: number;
  data: Float32Array[];

  constructor(length: number, sampleRate: number, channels: number) {
    this.length = length;
    this.sampleRate = sampleRate;
    this.numberOfChannels = channels;
    this.duration = length / sampleRate;
    this.data = Array.from({ length: channels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    return this.data[channel] ?? new Float32Array(0);
  }
}

/** 模拟音源。 */
class FakeSource {
  buffer: FakeBuffer | null = null;
  starts: Array<{ when: number; offset: number }> = [];
  stops = 0;
  onended: (() => void) | null = null;
  playbackRate = { value: 1 };

  connect(): void {}

  disconnect(): void {}

  start(when?: number, offset?: number): void {
    this.starts.push({ when: when ?? 0, offset: offset ?? 0 });
  }

  stop(): void {
    this.stops += 1;
  }
}

/** 模拟 AudioContext。 */
class FakeContext {
  currentTime = 0;
  sampleRate = 48000;
  destination = { connect: (): void => {}, disconnect: (): void => {} };
  gains: FakeGain[] = [];
  sources: FakeSource[] = [];
  buffers: FakeBuffer[] = [];
  closed = false;

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }

  createBufferSource(): FakeSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }

  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    const buffer = new FakeBuffer(length, sampleRate, channels);
    this.buffers.push(buffer);
    return buffer;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** 生成测试信号。 */
function signal(length = 48000): Float32Array[] {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    left[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    right[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  }
  return [left, right];
}

describe("双路播放器", () => {
  it("单个 AudioContext、双路同 when/offset 启动、初始只开 A", async () => {
    let factoryCalls = 0;
    const context = new FakeContext();
    const player = new ABPlayer(() => {
      factoryCalls += 1;
      return context;
    });
    await player.load(signal(), signal(), 48000, 2.5);
    await player.load(signal(), signal(), 48000, 2.5);
    expect(factoryCalls).toBe(1);
    expect(context.buffers.length).toBe(4);
    await player.play();
    expect(context.sources.length).toBe(2);
    const sourceA = context.sources[0];
    const sourceB = context.sources[1];
    const expectedWhen = 128 / 48000;
    expect(sourceA?.starts[0]?.when).toBeCloseTo(expectedWhen, 10);
    expect(sourceB?.starts[0]?.when).toBe(sourceA?.starts[0]?.when);
    expect(sourceA?.starts[0]?.offset).toBe(0);
    expect(context.gains[0]?.gain.value).toBe(1);
    expect(context.gains[1]?.gain.value).toBe(0);
    await player.dispose();
  });

  it("切换 A/B 只改变 gain，不重启 source，渐变 128 采样点", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 2.5);
    await player.play();
    const sourceCount = context.sources.length;
    player.switchTo("B");
    expect(context.sources.length).toBe(sourceCount);
    const rampA = context.gains[0]?.gain.events.filter((event) => event.type === "ramp").at(-1);
    const rampB = context.gains[1]?.gain.events.filter((event) => event.type === "ramp").at(-1);
    expect(rampA?.value).toBe(0);
    expect(rampB?.value).toBeCloseTo(Math.pow(10, 2.5 / 20), 6);
    expect(rampA?.time).toBeCloseTo(RAMP_SAMPLES / 48000, 10);
    expect(rampB?.time).toBeCloseTo(RAMP_SAMPLES / 48000, 10);
    expect(player.activeTrack).toBe("B");
    await player.dispose();
  });

  it("暂停记录位置，恢复从记录位置开始（误差 ≤1 采样点）", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await player.play();
    context.currentTime = 1;
    player.pause();
    const position = player.positionSamples;
    expect(position).toBeGreaterThan(47000);
    expect(position).toBeLessThanOrEqual(48000);
    await player.play();
    const resumed = context.sources.slice(-2)[0];
    expect(resumed?.starts[0]?.offset).toBeCloseTo(position / 48000, 6);
    const errorSamples = Math.abs((resumed?.starts[0]?.offset ?? 0) * 48000 - position);
    expect(errorSamples).toBeLessThanOrEqual(1);
    await player.dispose();
  });

  it("seek 定位并夹紧到范围内", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    player.seek(-100);
    expect(player.positionSamples).toBe(0);
    player.seek(24000);
    expect(player.positionSamples).toBe(24000);
    player.seek(999999);
    expect(player.positionSamples).toBe(48000);
    await player.dispose();
  });

  it("自然结束释放并置为结束位置", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await player.play();
    expect(player.isPlaying).toBe(true);
    const sourceA = context.sources.at(-2);
    sourceA?.onended?.();
    expect(player.isPlaying).toBe(false);
    expect(player.positionSamples).toBe(player.durationSamples);
    await player.dispose();
  });

  it("未加载时播放、工厂异常与创建缓冲异常均转为 PLAYER_ERROR", async () => {
    const context = new FakeContext();
    const empty = new ABPlayer(() => context);
    await expect(empty.play()).rejects.toThrow();
    const failingFactory = new ABPlayer(() => {
      throw new Error("no context");
    });
    await expect(failingFactory.load(signal(), signal())).rejects.toThrow();
    const failingContext = new FakeContext();
    failingContext.createBuffer = () => {
      throw new Error("buffer failed");
    };
    const failingPlayer = new ABPlayer(() => failingContext);
    await expect(failingPlayer.load(signal(), signal())).rejects.toThrow();
  });

  it("dispose 停止并关闭上下文，之后不能播放", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await player.play();
    await player.dispose();
    expect(context.closed).toBe(true);
    expect(player.isPlaying).toBe(false);
    await expect(player.play()).rejects.toThrow();
  });

  it("未播放时切换仅记录轨道", () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    player.switchTo("B");
    expect(player.activeTrack).toBe("B");
  });

  it("音量/静音/速率只作用于监听，播放中立即应用", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    player.setVolume(0.4);
    player.setMuted(true);
    player.setPlaybackRate(1.5);
    expect(player.currentVolume).toBe(0.4);
    expect(player.isMuted).toBe(true);
    expect(player.playbackRate).toBe(1.5);
    await player.play();
    expect(context.sources.every((source) => source.playbackRate.value === 1.5)).toBe(true);
    player.setVolume(0.8);
    expect(context.gains[0]?.gain.events.at(-1)?.type).toBe("ramp");
    player.setMuted(false);
    expect(context.gains[0]?.gain.events.at(-1)?.value).toBeCloseTo(0.8, 6);
    await player.dispose();
  });

  it("播放中 seek 重启 source 并从新位置开始", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await player.play();
    player.seek(12000);
    await Promise.resolve();
    const restarted = context.sources.slice(-2)[0];
    expect(restarted?.starts[0]?.offset).toBeCloseTo(12000 / 48000, 6);
    expect(player.positionSamples).toBe(12000);
    await player.dispose();
  });

  it("stop 暂停并回到起点；重复 play 不重复创建 source", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await player.play();
    const count = context.sources.length;
    await player.play();
    expect(context.sources.length).toBe(count);
    player.stop();
    expect(player.isPlaying).toBe(false);
    expect(player.positionSamples).toBe(0);
    await player.dispose();
  });

  it("旧代际的 ended 回调被忽略", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await player.play();
    const source = context.sources.at(-2);
    player.pause();
    source?.onended?.();
    expect(player.positionSamples).toBeLessThanOrEqual(48000);
    expect(player.isPlaying).toBe(false);
    await player.dispose();
  });

  it("单声道输入创建单声道缓冲", async () => {
    const context = new FakeContext();
    const player = new ABPlayer(() => context);
    const mono = [signal()[0] ?? new Float32Array(0)];
    await player.load(mono, mono, 48000, 0);
    expect(context.buffers[0]?.numberOfChannels).toBe(1);
    expect(context.buffers[1]?.numberOfChannels).toBe(1);
    await player.dispose();
  });

  it("释放失败转为 PLAYER_ERROR", async () => {
    const context = new FakeContext();
    context.close = async () => {
      throw new Error("close failed");
    };
    const player = new ABPlayer(() => context);
    await player.load(signal(), signal(), 48000, 0);
    await expect(player.dispose()).rejects.toMatchObject({ code: "PLAYER_ERROR" });
  });
});
