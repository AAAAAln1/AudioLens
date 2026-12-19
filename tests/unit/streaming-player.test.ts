// @vitest-environment node
/**
 * 流式播放器：双媒体元素 + 双 GainNode，A/B 只调增益、不重建 source。
 */
import { describe, expect, it } from "vitest";
import { StreamingPlayer, type MediaElementLike } from "../../src/app/streaming-player";
import { AudioLensError } from "../../src/core/errors";

/** 模拟 AudioParam。 */
class FakeParam {
  value = 0;
  events: string[] = [];

  setValueAtTime(value: number): void {
    this.value = value;
    this.events.push(`set:${value}`);
  }

  linearRampToValueAtTime(value: number): void {
    this.value = value;
    this.events.push(`ramp:${value}`);
  }

  cancelScheduledValues(): void {
    this.events.push("cancel");
  }
}

/** 模拟增益节点。 */
class FakeGain {
  gain = new FakeParam();
  connected: unknown[] = [];
  disconnected = false;

  connect(target: unknown): void {
    this.connected.push(target);
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

/** 模拟媒体源节点。 */
class FakeMediaSource {
  connected: unknown[] = [];
  disconnected = false;

  connect(target: unknown): void {
    this.connected.push(target);
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

/** 模拟 AudioContext。 */
class FakeContext {
  currentTime = 0;
  sampleRate = 48000;
  destination = { connect: (): void => undefined, disconnect: (): void => undefined };
  gains: FakeGain[] = [];
  sources: FakeMediaSource[] = [];
  resumed = 0;
  closed = false;

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }

  createMediaElementSource(): FakeMediaSource {
    const source = new FakeMediaSource();
    this.sources.push(source);
    return source;
  }

  async resume(): Promise<void> {
    this.resumed += 1;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** 模拟媒体元素。 */
class FakeElement implements MediaElementLike {
  src = "";
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  played = 0;
  pauses = 0;
  loads = 0;
  removed: string[] = [];
  failPlay = false;

  async play(): Promise<void> {
    if (this.failPlay) {
      throw new Error("play failed");
    }
    this.played += 1;
    this.paused = false;
  }

  pause(): void {
    this.pauses += 1;
    this.paused = true;
  }

  load(): void {
    this.loads += 1;
  }

  removeAttribute(name: string): void {
    this.removed.push(name);
  }
}

/**
 * 构造播放器与可控假环境。
 *
 * @returns 播放器、上下文、元素列表
 */
function createPlayer(): {
  player: StreamingPlayer;
  context: FakeContext;
  elements: FakeElement[];
} {
  const context = new FakeContext();
  const elements: FakeElement[] = [];
  const player = new StreamingPlayer(
    () => {
      const element = new FakeElement();
      elements.push(element);
      return element;
    },
    () => context,
  );
  return { player, context, elements };
}

describe("StreamingPlayer", () => {
  it("加载 URL 创建双元素与双增益，初始只开 A", async () => {
    const { player, context, elements } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 96000, -3);
    expect(elements).toHaveLength(2);
    expect(elements[0]?.src).toBe("blob:a");
    expect(elements[1]?.src).toBe("blob:b");
    expect(context.sources).toHaveLength(2);
    expect(context.gains).toHaveLength(2);
    expect(context.gains[0]?.gain.value).toBe(1);
    expect(context.gains[1]?.gain.value).toBe(0);
    expect(player.activeTrack).toBe("A");
    expect(player.durationSamples).toBe(96000);
  });

  it("处理后的 URL 为空时回退原声", async () => {
    const { player, elements } = createPlayer();
    await player.loadFromUrls("blob:a", null, 48000, 100);
    expect(elements[1]?.src).toBe("blob:a");
  });

  it("play 同步播放头、速率与增益；positionSamples 跟随元素时间", async () => {
    const { player, context, elements } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 96000, 0);
    player.setPlaybackRate(1.5);
    await player.play();
    expect(context.resumed).toBe(1);
    expect(elements[0]?.played).toBe(1);
    expect(elements[1]?.played).toBe(1);
    expect(elements[0]?.playbackRate).toBe(1.5);
    expect(player.isPlaying).toBe(true);
    elements[0]!.currentTime = 1;
    expect(player.positionSamples).toBe(48000);
    elements[0]!.currentTime = 999;
    expect(player.positionSamples).toBe(96000);
  });

  it("切换 A/B 只改增益并带斜坡，不重建元素或 source", async () => {
    const { player, context, elements } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 96000, 0);
    await player.play();
    const sourcesBefore = context.sources.length;
    player.switchTo("B");
    expect(context.sources.length).toBe(sourcesBefore);
    expect(elements).toHaveLength(2);
    expect(context.gains[1]?.gain.events.some((event) => event.startsWith("ramp"))).toBe(true);
    expect(context.gains[1]?.gain.value).toBeCloseTo(1, 6);
    expect(context.gains[0]?.gain.value).toBe(0);
    player.switchTo("B");
    expect(player.activeTrack).toBe("B");
  });

  it("未播放时切换只改状态，不调度斜坡", async () => {
    const { player, context } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 10, 0);
    player.switchTo("B");
    expect(player.activeTrack).toBe("B");
    expect(context.gains[1]?.gain.events).toHaveLength(0);
  });

  it("音量、静音与速率夹紧并应用到元素", async () => {
    const { player, elements } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 10, 0);
    await player.play();
    player.setVolume(2);
    expect(player.currentVolume).toBe(1);
    player.setVolume(Number.NaN);
    expect(player.currentVolume).toBe(1);
    player.setMuted(true);
    expect(player.isMuted).toBe(true);
    player.setPlaybackRate(9);
    expect(player.playbackRate).toBe(2);
    expect(elements[1]?.playbackRate).toBe(2);
    player.setPlaybackRate(Number.NaN);
    expect(player.playbackRate).toBe(1);
  });

  it("pause 保存位置；stop 回到 0；播放中 seek 会重新播放", async () => {
    const { player, elements } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 96000, 0);
    await player.play();
    elements[0]!.currentTime = 0.5;
    player.pause();
    expect(player.isPlaying).toBe(false);
    expect(player.positionSamples).toBe(24000);
    player.seek(48000);
    expect(elements[0]?.currentTime).toBeCloseTo(1, 6);
    expect(player.positionSamples).toBe(48000);
    player.stop();
    expect(player.positionSamples).toBe(0);
    await player.play();
    elements[0]!.currentTime = 0.25;
    player.seek(1000);
    await Promise.resolve();
    expect(elements[0]?.currentTime).toBeCloseTo(1000 / 48000, 6);
  });

  it("暂停状态下的 pause 无副作用", () => {
    const { player } = createPlayer();
    player.pause();
    expect(player.isPlaying).toBe(false);
  });

  it("非活动轨播放失败不影响主轨；resume 失败仍播放", async () => {
    const { player, context, elements } = createPlayer();
    context.resume = async (): Promise<void> => {
      throw new Error("resume failed");
    };
    await player.loadFromUrls("blob:a", "blob:b", 48000, 10, 0);
    elements[1]!.failPlay = true;
    await player.play();
    expect(player.isPlaying).toBe(true);
    expect(elements[0]?.played).toBe(1);
  });

  it("dispose 释放元素、节点与上下文，可重复调用", async () => {
    const { player, context, elements } = createPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 10, 0);
    await player.dispose();
    expect(context.closed).toBe(true);
    expect(elements[0]?.removed).toContain("src");
    expect(context.sources[0]?.disconnected).toBe(true);
    await expect(player.dispose()).resolves.toBeUndefined();
  });

  it("默认工厂在缺少 Audio/AudioContext 时抛 PLAYER_ERROR", async () => {
    const player = new StreamingPlayer();
    const loadError = await player.loadFromUrls("a", null, 48000, 1).catch((error: unknown) => error);
    expect(loadError).toBeInstanceOf(AudioLensError);
    expect((loadError as AudioLensError).code).toBe("PLAYER_ERROR");
    await expect(player.load()).rejects.toMatchObject({ code: "PLAYER_ERROR" });
  });

  it("上下文创建失败时包装为 PLAYER_ERROR", async () => {
    const player = new StreamingPlayer(
      () => new FakeElement(),
      () => {
        throw new Error("no context");
      },
    );
    const error = await player.loadFromUrls("a", null, 48000, 1).catch((reason: unknown) => reason);
    expect((error as AudioLensError).code).toBe("PLAYER_ERROR");
    expect((error as AudioLensError).message).toContain("no context");
  });
});
