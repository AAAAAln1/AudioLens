// @vitest-environment node
/**
 * 第 7.1/7.2 节规模与异常矩阵（S1–S10、E3）。
 *
 * 大体积素材不在仓库内生成：S5/S6 用「容量判定 + 注入预算强制流式」验证同一路径，
 * 真实长素材的测量与内存表现由流式测量路径按需验证。
 */
import { describe, expect, it } from "vitest";
import { decodeAudioFile, isSupportedFileName, validateAudioFile } from "../../src/app/audio-decode";
import { assessCapacity } from "../../src/core/audio/import-budget";
import { readWavHeader, decodeWav } from "../../src/core/audio/wav";
import { measureAudioSource } from "../../src/core/measure/streaming";
import { measure } from "../../src/core/measure/index";
import { encodeWav } from "../../src/core/audio/wav";

/** 采样率上限/下限（与 config/limits.json 一致）。 */
const MIN_RATE = 8000;
const MAX_RATE = 192000;

/**
 * 构造指定长度与格式的 WAV 字节（数据区为零），避免大数组编码耗时。
 *
 * @param frames 每声道帧数
 * @param channels 声道数
 * @param sampleRate 采样率
 * @param bitDepth 位深
 * @param format 1=PCM，3=float
 * @returns WAV 字节
 */
function silentWav(
  frames: number,
  channels: number,
  sampleRate: number,
  bitDepth: 16 | 24 | 32,
  format: 1 | 3 = 1,
): Uint8Array {
  const bytesPerSample = bitDepth / 8;
  const dataLength = frames * channels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, bitDepth, true);
  ascii(36, "data");
  view.setUint32(40, dataLength, true);
  return new Uint8Array(buffer);
}

/**
 * 构造 File。
 *
 * @param bytes 字节
 * @param name 文件名
 * @returns 文件
 */
function fileOf(bytes: Uint8Array, name: string): File {
  return new File([bytes], name, { type: "audio/wav" });
}

/**
 * 生成 1kHz 双声道测试音。
 *
 * @param frames 帧数
 * @param sampleRate 采样率
 * @returns 声道
 */
function tone(frames: number, sampleRate: number): Float32Array[] {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * 0.5;
    left[i] = value;
    right[i] = -value;
  }
  return [left, right];
}

describe("S 规模矩阵", () => {
  it("S1：1 秒双声道 48kHz 16-bit 全流程（解码 + 测量）", async () => {
    const decoded = await decodeAudioFile(
      fileOf(encodeWav(tone(48000, 48000), { sampleRate: 48000, bitDepth: 16 }), "s1.wav"),
    );
    expect(decoded.mode).toBe("memory");
    expect(decoded.samplesPerChannel).toBe(48000);
    const result = measure(decoded.samples, decoded.sampleRate);
    expect(result.samplesPerChannel).toBe(48000);
    expect(Number.isFinite(result.lufs)).toBe(true);
  });

  it("S2：原上限边界 8,640,000 帧不再被拒绝", async () => {
    const decoded = await decodeAudioFile(fileOf(silentWav(8640000, 1, 48000, 16), "s2.wav"));
    expect(decoded.mode).toBe("memory");
    expect(decoded.samplesPerChannel).toBe(8640000);
    decoded.source.dispose();
  });

  it("S3：32-bit float 双声道正常解码", async () => {
    const samples = [new Float32Array([0.5, -0.5, 0.25]), new Float32Array([-0.5, 0.5, -0.25])];
    const decoded = await decodeAudioFile(fileOf(encodeWav(samples, { sampleRate: 48000, bitDepth: 32 }), "s3.wav"));
    expect(decoded.mode).toBe("memory");
    expect(decoded.samples[0]?.[0]).toBeCloseTo(0.5, 6);
    expect(decoded.samples[1]?.[2]).toBeCloseTo(-0.25, 6);
  });

  it("S4：44.1kHz 24-bit 双声道解码", async () => {
    const decoded = await decodeAudioFile(
      fileOf(encodeWav(tone(4410, 44100), { sampleRate: 44100, bitDepth: 24 }), "s4.wav"),
    );
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.samplesPerChannel).toBe(4410);
  });

  it("S5：60 分钟双声道 24-bit 判定为流式，且流式来源可分块读取与测量", async () => {
    const verdict = assessCapacity({
      totalSamples: 60 * 60 * 48000,
      channels: 2,
      sampleRate: 48000,
      fileBytes: 60 * 60 * 48000 * 2 * 3,
      streamingAvailable: true,
      budget: { availableBytes: 256 * 1024 * 1024, requiredCopies: 4 },
    });
    expect(verdict.mode).toBe("streaming");
    expect(verdict.durationSeconds).toBe(3600);
    // 以 2 秒真实文件强制流式，验证同一路径的分块读取与流式测量。
    const frames = 96000;
    const decoded = await decodeAudioFile(
      fileOf(encodeWav(tone(frames, 48000), { sampleRate: 48000, bitDepth: 24 }), "s5.wav"),
      {
        budget: { availableBytes: 64 * 1024, requiredCopies: 4 },
      },
    );
    expect(decoded.mode).toBe("streaming");
    const chunk = await decoded.source.read(1000, 9600);
    expect(chunk[0]?.length).toBe(9600);
    const streaming = await measureAudioSource(decoded.source, 9600);
    expect(streaming.samplesPerChannel).toBe(frames);
    decoded.source.dispose();
  });

  it("S6：120 分钟单声道判定为流式，时长换算正确", () => {
    const verdict = assessCapacity({
      totalSamples: 120 * 60 * 48000,
      channels: 1,
      sampleRate: 48000,
      fileBytes: 120 * 60 * 48000 * 2,
      streamingAvailable: true,
      budget: { availableBytes: 256 * 1024 * 1024, requiredCopies: 4 },
    });
    expect(verdict.mode).toBe("streaming");
    expect(verdict.durationSeconds).toBe(7200);
  });

  it("S7：300MB 压缩文件通过扩展名校验，不被导入层拒绝", async () => {
    const file = new File([new Uint8Array(4)], "large.mp3", { type: "audio/mpeg" });
    Object.defineProperty(file, "size", { value: 300 * 1024 * 1024 });
    expect(isSupportedFileName(file.name)).toBe(true);
    expect(() => validateAudioFile(file)).not.toThrow();
    const verdict = assessCapacity({
      totalSamples: null,
      channels: 2,
      sampleRate: 48000,
      fileBytes: file.size,
      streamingAvailable: false,
      budget: { availableBytes: 256 * 1024 * 1024 },
    });
    expect(verdict.mode).toBe("memory");
    expect(verdict.message).toBeNull();
  });

  it("S8：96kHz 双声道解码 + 流式测量重采样路径", async () => {
    const frames = 9600;
    const decoded = await decodeAudioFile(
      fileOf(encodeWav(tone(frames, 96000), { sampleRate: 96000, bitDepth: 24 }), "s8.wav"),
    );
    expect(decoded.sampleRate).toBe(96000);
    const streaming = await measureAudioSource(decoded.source, 4800);
    expect(streaming.sampleRate).toBe(96000);
    expect(Number.isFinite(streaming.lufs)).toBe(true);
    decoded.source.dispose();
  });

  it("S9：8kHz 单声道下限正常解码与测量", async () => {
    const frames = 8000;
    const decoded = await decodeAudioFile(
      fileOf(encodeWav(tone(frames, MIN_RATE), { sampleRate: MIN_RATE, bitDepth: 16 }), "s9.wav"),
    );
    expect(decoded.sampleRate).toBe(MIN_RATE);
    const result = measure(decoded.samples, decoded.sampleRate);
    expect(result.samplesPerChannel).toBe(frames);
  });

  it("S10：192kHz 上限正常解码与测量", async () => {
    const frames = 9600;
    const decoded = await decodeAudioFile(
      fileOf(encodeWav(tone(frames, MAX_RATE), { sampleRate: MAX_RATE, bitDepth: 32 }), "s10.wav"),
    );
    expect(decoded.sampleRate).toBe(MAX_RATE);
    const result = measure(decoded.samples, decoded.sampleRate);
    expect(result.samplesPerChannel).toBe(frames);
  });
});

describe("E 异常矩阵补充", () => {
  it("E3：data 块声明长度大于文件时按实际字节解码", () => {
    const frames = 100;
    const bytes = silentWav(frames, 1, 48000, 16);
    const truncated = bytes.slice(0, 44 + frames * 2);
    const view = new DataView(truncated.buffer, truncated.byteOffset, truncated.byteLength);
    view.setUint32(40, frames * 2 * 4, true);
    const header = readWavHeader(truncated);
    expect(header.dataLength).toBe(frames * 2 * 4);
    const decoded = decodeWav(truncated);
    expect(decoded.samples[0]?.length).toBe(frames);
  });
});
