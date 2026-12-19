// @vitest-environment jsdom
/**
 * 音频解码：自研 WAV 路径、浏览器 AudioContext 路径、容量协商与流式来源。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeAudioFile,
  isStreamingAvailable,
  isSupportedFileName,
  probeAudioFile,
  validateAudioFile,
} from "../../src/app/audio-decode";
import { assessCapacity, capacityError, formatDurationLabel } from "../../src/core/audio/import-budget";
import { encodeWav } from "../../src/core/audio/wav";
import { AudioLensError } from "../../src/core/errors";

/** 假音频缓冲。 */
interface FakeBuffer {
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly length: number;
  getChannelData(channel: number): Float32Array;
}

/** 浏览器解码桩状态。 */
const fake = {
  buffer: null as FakeBuffer | null,
  fail: false,
  closed: false,
};

/**
 * 构造假缓冲。
 *
 * @param overrides 覆盖
 * @returns 缓冲
 */
function fakeBuffer(overrides: Partial<FakeBuffer> = {}): FakeBuffer {
  return {
    numberOfChannels: 2,
    sampleRate: 44100,
    length: 100,
    getChannelData: (channel: number) => new Float32Array([channel + 1, 2, 3]),
    ...overrides,
  };
}

/**
 * 安装 AudioContext 桩。
 */
function installAudioContext(): void {
  fake.closed = false;
  vi.stubGlobal(
    "AudioContext",
    class {
      async decodeAudioData(): Promise<FakeBuffer> {
        if (fake.fail || !fake.buffer) {
          throw new Error("decode failed");
        }
        return fake.buffer;
      }

      async close(): Promise<void> {
        fake.closed = true;
      }
    },
  );
}

/**
 * 构造带 arrayBuffer 的文件（jsdom 的 File 未实现该方法）。
 *
 * @param bytes 内容
 * @param name 文件名
 * @returns 文件
 */
function fileOf(bytes: Uint8Array, name: string): File {
  const file = new File([bytes], name);
  if (typeof file.arrayBuffer !== "function") {
    Object.defineProperty(file, "arrayBuffer", {
      value: async (): Promise<ArrayBuffer> => bytes.slice().buffer,
    });
  }
  return file;
}

/**
 * 安装 Blob.arrayBuffer（jsdom 的 Blob 未实现）。
 */
function installBlobArrayBuffer(): void {
  const prototype = Blob.prototype as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (typeof prototype.arrayBuffer === "function") {
    return;
  }
  Object.defineProperty(prototype, "arrayBuffer", {
    value: function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    },
    configurable: true,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  fake.buffer = null;
  fake.fail = false;
  fake.closed = false;
});

describe("isSupportedFileName / validateAudioFile", () => {
  it("扩展名大小写不敏感", () => {
    expect(isSupportedFileName("a.WAV")).toBe(true);
    expect(isSupportedFileName("a.mp4")).toBe(true);
    expect(isSupportedFileName("a.ogg")).toBe(false);
  });

  it("不支持格式报错，但大文件不再被导入层拒绝", () => {
    expect(() => validateAudioFile(new File([], "a.ogg"))).toThrow(AudioLensError);
    const big = new File([new Uint8Array(4)], "big.wav");
    Object.defineProperty(big, "size", { value: 300 * 1024 * 1024 });
    expect(() => validateAudioFile(big)).not.toThrow();
  });
});

describe("probeAudioFile", () => {
  it("WAV 只读取头部即可获得帧数", async () => {
    const samples = [new Float32Array(4800), new Float32Array(4800)];
    const bytes = encodeWav(samples, { sampleRate: 48000, bitDepth: 24 });
    const probe = await probeAudioFile(fileOf(bytes, "mix.wav"));
    expect(probe.kind).toBe("wav");
    if (probe.kind === "wav") {
      expect(probe.header.channels).toBe(2);
      expect(probe.header.dataLength).toBe(bytes.length - probe.header.dataOffset);
    }
    const other = await probeAudioFile(fileOf(new Uint8Array([1, 2]), "song.mp3"));
    expect(other.kind).toBe("other");
  });

  it("RIFF 损坏时报 DECODE_FAILED", async () => {
    await expect(probeAudioFile(fileOf(new Uint8Array(64), "bad.wav"))).rejects.toMatchObject({
      code: "DECODE_FAILED",
    });
  });
});

describe("decodeAudioFile", () => {
  it("自研解码标准 WAV", async () => {
    const samples = [new Float32Array([0.25, -0.25, 0.5]), new Float32Array([0.1, -0.1, 0.2])];
    const bytes = encodeWav(samples, { sampleRate: 48000, bitDepth: 16 });
    const decoded = await decodeAudioFile(fileOf(bytes, "mix.wav"));
    expect(decoded.sampleRate).toBe(48000);
    expect(decoded.channels).toBe(2);
    expect(decoded.samplesPerChannel).toBe(3);
    expect(decoded.mode).toBe("memory");
    expect(decoded.samples[0]?.[0]).toBeCloseTo(0.25, 3);
    expect(decoded.source.meta.totalSamples).toBe(3);
  });

  it("超出预算的 WAV 走流式来源且可按块读取", async () => {
    installBlobArrayBuffer();
    const frames = 96000;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      left[i] = Math.sin(i / 10) * 0.5;
      right[i] = Math.cos(i / 10) * 0.5;
    }
    const bytes = encodeWav([left, right], { sampleRate: 48000, bitDepth: 24 });
    const decoded = await decodeAudioFile(fileOf(bytes, "long.wav"), {
      budget: { availableBytes: 64 * 1024, requiredCopies: 4 },
    });
    expect(decoded.mode).toBe("streaming");
    expect(decoded.samples).toHaveLength(0);
    expect(decoded.samplesPerChannel).toBe(frames);
    expect(decoded.longAudio).toBe(false);
    const chunk = await decoded.source.read(1000, 512);
    expect(chunk[0]?.length).toBe(512);
    expect(chunk[0]?.[0]).toBeCloseTo(left[1000] ?? 0, 5);
    expect(chunk[1]?.[511]).toBeCloseTo(right[1511] ?? 0, 5);
    decoded.source.dispose();
  });

  it("流式不可用且超出预算时报 FILE_TOO_LARGE 并含时长与建议", async () => {
    installBlobArrayBuffer();
    expect(isStreamingAvailable()).toBe(true);
    const samples = [new Float32Array(48000), new Float32Array(48000)];
    const bytes = encodeWav(samples, { sampleRate: 48000, bitDepth: 16 });
    const file = fileOf(bytes, "huge.wav");
    const error = await decodeAudioFile(file, {
      budget: { availableBytes: 4096 },
      streamingAvailable: false,
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AudioLensError);
    const wrapped = error as AudioLensError;
    expect(wrapped.code).toBe("FILE_TOO_LARGE");
    expect(wrapped.message).toContain("时长");
    expect(wrapped.message).toContain("MB");
    expect(wrapped.message).toContain("建议");
    expect(wrapped.details?.durationSeconds).toBe(1);
  });

  it("非法 WAV 且无 AudioContext 时报解码失败", async () => {
    await expect(decodeAudioFile(fileOf(new Uint8Array([1, 2, 3]), "bad.wav"))).rejects.toMatchObject({
      code: "DECODE_FAILED",
    });
  });

  it("浏览器解码路径复用缓冲并关闭上下文", async () => {
    installAudioContext();
    fake.buffer = fakeBuffer();
    const decoded = await decodeAudioFile(fileOf(new Uint8Array([1, 2]), "song.mp3"));
    expect(decoded.channels).toBe(2);
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.samplesPerChannel).toBe(100);
    expect(decoded.samples[0]).toBeInstanceOf(Float32Array);
    expect(fake.closed).toBe(true);
  });

  it("浏览器解码失败时报 DECODE_FAILED；内存不足映射为 FILE_TOO_LARGE", async () => {
    installAudioContext();
    fake.fail = true;
    await expect(decodeAudioFile(fileOf(new Uint8Array([1]), "song.m4a"))).rejects.toMatchObject({
      code: "DECODE_FAILED",
    });
    expect(fake.closed).toBe(true);
    vi.unstubAllGlobals();
    vi.stubGlobal(
      "AudioContext",
      class {
        async decodeAudioData(): Promise<FakeBuffer> {
          throw new RangeError("Array buffer allocation failed");
        }

        async close(): Promise<void> {}
      },
    );
    const error = await decodeAudioFile(fileOf(new Uint8Array([1]), "big.mp3")).catch((reason: unknown) => reason);
    expect((error as AudioLensError).code).toBe("FILE_TOO_LARGE");
    expect((error as AudioLensError).message).toContain("建议");
  });

  it("声道数与采样率不支持时报 UNSUPPORTED_FORMAT；长度不再设上限", async () => {
    installAudioContext();
    fake.buffer = fakeBuffer({ numberOfChannels: 3 });
    await expect(decodeAudioFile(fileOf(new Uint8Array([1]), "a.mp3"))).rejects.toMatchObject({
      code: "UNSUPPORTED_FORMAT",
    });
    fake.buffer = fakeBuffer({ sampleRate: 1000 });
    await expect(decodeAudioFile(fileOf(new Uint8Array([1]), "b.mp3"))).rejects.toMatchObject({
      code: "UNSUPPORTED_FORMAT",
    });
    fake.buffer = fakeBuffer({ length: 8640001 });
    const decoded = await decodeAudioFile(fileOf(new Uint8Array([1]), "c.mp3"));
    expect(decoded.samplesPerChannel).toBe(8640001);
  });
});

describe("容量判定", () => {
  it("按时长与预算给出模式与数字", () => {
    const verdict = assessCapacity({
      totalSamples: 48000 * 60 * 60 * 2,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 300 * 1024 * 1024,
      streamingAvailable: true,
      budget: { availableBytes: 300 * 1024 * 1024, requiredCopies: 4 },
    });
    expect(verdict.mode).toBe("streaming");
    expect(verdict.durationSeconds).toBe(7200);
    expect(verdict.requiredBytes).toBe(48000 * 60 * 60 * 2 * 2 * 4);
    expect(formatDurationLabel(verdict.durationSeconds)).toBe("2:00:00");
  });

  it("流式不可用时构造含数字与建议的错误", () => {
    const verdict = assessCapacity({
      totalSamples: 48000 * 600,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 115 * 1024 * 1024,
      streamingAvailable: false,
      budget: { availableBytes: 32 * 1024 * 1024, requiredCopies: 4 },
    });
    expect(verdict.mode).toBe("unavailable");
    const error = capacityError(verdict, "a.wav");
    expect(error.code).toBe("FILE_TOO_LARGE");
    expect(error.message).toContain("10:00");
    expect(error.message).toContain("MB");
    expect(error.message).toContain("Chrome/Edge");
  });
});
