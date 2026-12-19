/**
 * 流式 WAV 写出：头回填、位深语义、错误路径与解码回读。
 */
import { describe, expect, it } from "vitest";
import { decodeWav } from "../../src/core/audio/wav";
import { WavStreamWriter, partsToBlob } from "../../src/core/export/wav-stream";
import { AudioLensError } from "../../src/core/errors";

/**
 * 合并字节块。
 *
 * @param parts 字节块
 * @returns 连续字节
 */
function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

describe("WavStreamWriter", () => {
  it("参数非法时抛 EXPORT_FAILED", () => {
    expect(() => new WavStreamWriter({ sampleRate: 48000, bitDepth: 16, channels: 3 })).toThrow(AudioLensError);
    expect(() => new WavStreamWriter({ sampleRate: 0, bitDepth: 16, channels: 1 })).toThrow(AudioLensError);
  });

  it("16-bit 写出可被解码回读且长度正确", () => {
    const writer = new WavStreamWriter({ sampleRate: 48000, bitDepth: 16, channels: 2, dither: "none" });
    const left = new Float32Array([0.25, -0.5]);
    const right = new Float32Array([0.5, -0.25]);
    writer.write([left, right]);
    writer.write([new Float32Array([0]), new Float32Array([0])]);
    expect(writer.bytesWritten).toBe(3 * 2 * 2);
    const parts = writer.finish();
    expect(writer.finish()).toBe(parts);
    const bytes = concat(parts);
    const decoded = decodeWav(bytes);
    expect(decoded.sampleRate).toBe(48000);
    expect(decoded.channels).toBe(2);
    expect(decoded.samples[0]?.[0]).toBeCloseTo(0.25, 3);
    expect(decoded.samples[1]?.[0]).toBeCloseTo(0.5, 3);
    // RIFF/data 长度回填为真实数据字节数。
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(40, true)).toBe(writer.bytesWritten);
    expect(view.getUint32(4, true)).toBe(36 + writer.bytesWritten);
    expect(partsToBlob(parts).size).toBe(bytes.length);
  });

  it("24-bit 与 32-bit float 语义正确", () => {
    const mono24 = new WavStreamWriter({ sampleRate: 44100, bitDepth: 24, channels: 1 });
    mono24.write([new Float32Array([1, -1])]);
    const decoded24 = decodeWav(concat(mono24.finish()));
    expect(decoded24.samples[0]?.[0]).toBeCloseTo(1, 5);
    expect(decoded24.samples[0]?.[1]).toBeCloseTo(-1, 5);

    const mono32 = new WavStreamWriter({ sampleRate: 48000, bitDepth: 32, channels: 1 });
    mono32.write([new Float32Array([0.125, -0.75])]);
    const decoded32 = decodeWav(concat(mono32.finish()));
    expect(decoded32.samples[0]?.[0]).toBeCloseTo(0.125, 6);
    expect(decoded32.samples[0]?.[1]).toBeCloseTo(-0.75, 6);
  });

  it("超界样本被夹紧，单声道写入忽略多余声道", () => {
    const writer = new WavStreamWriter({ sampleRate: 48000, bitDepth: 16, channels: 1, dither: "none" });
    writer.write([new Float32Array([2, -2]), new Float32Array([0.9, 0.9])]);
    expect(writer.bytesWritten).toBe(2 * 2);
    const decoded = decodeWav(concat(writer.finish()));
    expect(decoded.samples[0]?.[0]).toBeCloseTo(1, 3);
    expect(decoded.samples[0]?.[1]).toBeCloseTo(-1, 3);
  });

  it("空写入与结束后写入的行为", () => {
    const writer = new WavStreamWriter({ sampleRate: 48000, bitDepth: 16, channels: 2 });
    writer.write([]);
    writer.write([new Float32Array(0), new Float32Array(0)]);
    expect(writer.bytesWritten).toBe(0);
    const parts = writer.finish();
    expect(concat(parts).length).toBe(44);
    expect(() => writer.write([new Float32Array([0]), new Float32Array([0])])).toThrow(AudioLensError);
  });

  it("声道长度不一致时拒绝", () => {
    const writer = new WavStreamWriter({ sampleRate: 48000, bitDepth: 16, channels: 2 });
    expect(() => writer.write([new Float32Array(2), new Float32Array(3)])).toThrow(AudioLensError);
  });
});
