// @vitest-environment node
/**
 * 混合播放器：整段数组走 AudioBuffer，URL 走流式媒体元素，按加载方式切换。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { HybridPlayer } from "../../src/app/hybrid-player";

/** 模拟 AudioParam。 */
class FakeParam {
  value = 0;

  setValueAtTime(value: number): void {
    this.value = value;
  }

  linearRampToValueAtTime(value: number): void {
    this.value = value;
  }

  cancelScheduledValues(): void {
    // no-op
  }
}

/** 模拟增益。 */
class FakeGain {
  gain = new FakeParam();

  connect(): void {
    // no-op
  }

  disconnect(): void {
    // no-op
  }
}

/** 模拟缓冲。 */
class FakeBuffer {
  readonly length: number;
  readonly duration: number;
  private readonly data: Float32Array[];

  constructor(length: number, sampleRate: number, channels: number) {
    this.length = length;
    this.duration = length / sampleRate;
    this.data = Array.from({ length: channels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    return this.data[channel] ?? new Float32Array(0);
  }
}

/** 模拟缓冲源。 */
class FakeSource {
  buffer: FakeBuffer | null = null;
  onended: (() => void) | null = null;
  playbackRate = { value: 1 };
  started = 0;
  stopped = 0;

  connect(): void {
    // no-op
  }

  disconnect(): void {
    // no-op
  }

  start(): void {
    this.started += 1;
  }

  stop(): void {
    this.stopped += 1;
  }
}

/** 模拟上下文。 */
class FakeContext {
  currentTime = 0;
  sampleRate = 48000;
  destination = { connect: (): void => undefined, disconnect: (): void => undefined };
  closed = false;

  createGain(): FakeGain {
    return new FakeGain();
  }

  createBuffer(channels: number, length: number, sampleRate: number): FakeBuffer {
    return new FakeBuffer(length, sampleRate, channels);
  }

  createBufferSource(): FakeSource {
    return new FakeSource();
  }

  createMediaElementSource(): { connect: () => void; disconnect: () => void } {
    return { connect: (): void => undefined, disconnect: (): void => undefined };
  }

  async resume(): Promise<void> {
    // no-op
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * 安装浏览器音频桩。
 */
function installAudio(): void {
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal(
    "Audio",
    class {
      src = "";
      currentTime = 0;
      playbackRate = 1;
      paused = true;
      preload = "";
      async play(): Promise<void> {
        this.paused = false;
      }
      pause(): void {
        this.paused = true;
      }
      load(): void {
        // no-op
      }
      removeAttribute(): void {
        // no-op
      }
    },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * 构造声道。
 *
 * @returns 声道
 */
function channels(): Float32Array[] {
  return [new Float32Array([0.1, 0.2, 0.3]), new Float32Array([0.3, 0.2, 0.1])];
}

describe("HybridPlayer", () => {
  it("整段加载走 AudioBuffer，播放控制委托给内存播放器", async () => {
    installAudio();
    const player = new HybridPlayer();
    await player.load(channels(), channels(), 48000, 0);
    expect(player.durationSamples).toBe(3);
    expect(player.activeTrack).toBe("A");
    await player.play();
    expect(player.isPlaying).toBe(true);
    player.seek(1);
    expect(player.positionSamples).toBe(1);
    player.switchTo("B");
    expect(player.activeTrack).toBe("B");
    player.setVolume(0.5);
    player.setMuted(true);
    player.setPlaybackRate(1.25);
    player.pause();
    expect(player.isPlaying).toBe(false);
    player.stop();
    expect(player.positionSamples).toBe(0);
    await player.dispose();
  });

  it("URL 加载切换到流式播放器，再次整段加载会释放流式资源", async () => {
    installAudio();
    const player = new HybridPlayer();
    await player.loadFromUrls("blob:a", "blob:b", 48000, 96000, -2);
    expect(player.durationSamples).toBe(96000);
    await player.play();
    expect(player.isPlaying).toBe(true);
    player.switchTo("B");
    expect(player.activeTrack).toBe("B");
    player.seek(48000);
    expect(player.positionSamples).toBe(48000);
    player.setVolume(0.4);
    player.setMuted(false);
    player.setPlaybackRate(0.75);
    player.pause();
    expect(player.isPlaying).toBe(false);
    player.stop();
    expect(player.positionSamples).toBe(0);
    await player.load(channels(), channels(), 48000, 0);
    expect(player.durationSamples).toBe(3);
    expect(player.activeTrack).toBe("A");
    await player.dispose();
    await player.dispose();
  });

  it("缺少浏览器音频能力时 URL 加载报 PLAYER_ERROR", async () => {
    const player = new HybridPlayer();
    await expect(player.loadFromUrls("a", null, 48000, 1)).rejects.toMatchObject({ code: "PLAYER_ERROR" });
    await player.dispose();
  });
});
