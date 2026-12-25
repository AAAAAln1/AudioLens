import { describe, expect, it } from "vitest";
import { decodeWav, encodeWav, readWavHeader } from "../../src/core/audio/wav";

const SAMPLE_RATE = 48000;

/**
 * 构造自定义格式 WAV（用于 32-bit PCM 与 EXTENSIBLE）。
 *
 * @param format 1 = PCM，3 = float
 * @param bits 位深
 * @param samples 归一化样本
 * @param extensible 是否使用 WAVE_FORMAT_EXTENSIBLE
 * @returns WAV 字节
 */
function buildWav(format: 1 | 3, bits: 16 | 24 | 32, samples: number[], extensible = false): Uint8Array {
  const bytesPerSample = bits / 8;
  const dataLength = samples.length * bytesPerSample;
  const fmtSize = extensible ? 40 : 16;
  const dataOffset = 12 + 8 + fmtSize + 8;
  const buffer = new ArrayBuffer(dataOffset + dataLength);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, fmtSize, true);
  view.setUint16(20, extensible ? 0xfffe : format, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, bits, true);
  if (extensible) {
    view.setUint16(36, 22, true);
    view.setUint16(38, bits, true);
    view.setUint32(40, 0, true);
    view.setUint32(44, format, true);
    view.setUint16(48, 0, true);
    view.setUint16(50, 0x0010, true);
    const tail = [0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
    tail.forEach((value, index) => view.setUint8(52 + index, value));
  }
  writeAscii(dataOffset - 8, "data");
  view.setUint32(dataOffset - 4, dataLength, true);
  let offset = dataOffset;
  for (const sample of samples) {
    if (format === 3) {
      view.setFloat32(offset, sample, true);
    } else if (bits === 16) {
      view.setInt16(offset, Math.round(sample * 32768), true);
    } else if (bits === 24) {
      const value = Math.round(sample * 8388608);
      view.setUint8(offset, value & 0xff);
      view.setUint8(offset + 1, (value >> 8) & 0xff);
      view.setUint8(offset + 2, (value >> 16) & 0xff);
    } else {
      view.setInt32(offset, Math.round(sample * 2147483648), true);
    }
    offset += bytesPerSample;
  }
  return new Uint8Array(buffer);
}

/** 生成正弦。 */
function sine(seconds: number, amplitude: number, frequency = 440): Float32Array {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
  }
  return output;
}

describe("WAV 编解码", () => {
  it("16/24/32f 单/双声道往返一致", () => {
    const mono = sine(0.1, 0.5);
    const stereoRight = sine(0.1, 0.25, 880);
    const cases: Array<{ channels: Float32Array[]; bitDepth: 16 | 24 | 32; tolerance: number }> = [
      { channels: [mono], bitDepth: 16, tolerance: 1 / 32768 + 1e-7 },
      { channels: [mono, stereoRight], bitDepth: 16, tolerance: 1 / 32768 + 1e-7 },
      { channels: [mono], bitDepth: 24, tolerance: 2 / 8388608 },
      { channels: [mono, stereoRight], bitDepth: 24, tolerance: 2 / 8388608 },
      { channels: [mono], bitDepth: 32, tolerance: 1e-7 },
      { channels: [mono, stereoRight], bitDepth: 32, tolerance: 1e-7 },
    ];
    for (const testCase of cases) {
      const bytes = encodeWav(testCase.channels, {
        sampleRate: SAMPLE_RATE,
        bitDepth: testCase.bitDepth,
        dither: "none",
      });
      const decoded = decodeWav(bytes);
      expect(decoded.sampleRate).toBe(SAMPLE_RATE);
      expect(decoded.channels).toBe(testCase.channels.length);
      for (let c = 0; c < testCase.channels.length; c += 1) {
        const expected = testCase.channels[c];
        const actual = decoded.samples[c];
        expect(expected).toBeDefined();
        expect(actual).toBeDefined();
        if (!expected || !actual) {
          return;
        }
        expect(actual.length).toBe(expected.length);
        for (let i = 0; i < expected.length; i += 1) {
          expect(Math.abs((actual[i] ?? 0) - (expected[i] ?? 0))).toBeLessThanOrEqual(testCase.tolerance);
        }
      }
    }
  });

  it("文件头包含 RIFF/fmt/data，16-bit 不含 fact 块", () => {
    const mono = sine(0.05, 0.3);
    for (const bitDepth of [16, 24, 32] as const) {
      const bytes = encodeWav([mono], { sampleRate: SAMPLE_RATE, bitDepth, dither: "none" });
      const text = Buffer.from(bytes).toString("latin1", 0, Math.min(bytes.length, 120));
      expect(text.startsWith("RIFF")).toBe(true);
      expect(text).toContain("WAVE");
      expect(text).toContain("fmt ");
      expect(text).toContain("data");
      const header = readWavHeader(bytes);
      expect(header.bitsPerSample).toBe(bitDepth);
      expect(header.channels).toBe(1);
      expect(header.sampleRate).toBe(SAMPLE_RATE);
      expect(header.audioFormat).toBe(bitDepth === 32 ? 3 : 1);
      expect(header.dataLength).toBe(mono.length * (bitDepth / 8));
    }
    const sixteen = encodeWav([mono], { sampleRate: SAMPLE_RATE, bitDepth: 16, dither: "none" });
    expect(Buffer.from(sixteen).toString("latin1")).not.toContain("fact");
  });

  it("24-bit 符号扩展正确", () => {
    const signal = new Float32Array([-0.5, 0.5, -0.25, 0.25]);
    const bytes = encodeWav([signal], { sampleRate: SAMPLE_RATE, bitDepth: 24, dither: "none" });
    const decoded = decodeWav(bytes);
    const channel = decoded.samples[0];
    expect(channel).toBeDefined();
    if (!channel) {
      return;
    }
    for (let i = 0; i < signal.length; i += 1) {
      expect(Math.abs((channel[i] ?? 0) - (signal[i] ?? 0))).toBeLessThanOrEqual(2 / 8388608);
    }
  });

  it("32-bit float 携带 NaN/Infinity 时拒绝解码", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => decodeWav(buildWav(3, 32, [0.1, bad]))).toThrow(/NaN|Infinity/);
    }
  });

  it("24-bit 数据长度非帧对齐时忽略尾部残帧", () => {
    const samples = [new Float32Array([-0.5, 0.5]), new Float32Array([0.25, -0.25])];
    const encoded = encodeWav(samples, { sampleRate: SAMPLE_RATE, bitDepth: 24, dither: "none" });
    const extended = new Uint8Array(encoded.length + 3);
    extended.set(encoded);
    extended.set([0x11, 0x22, 0x33], encoded.length);
    const view = new DataView(extended.buffer);
    view.setUint32(4, extended.length - 8, true);
    view.setUint32(40, encoded.length - 44 + 3, true);
    const decoded = decodeWav(extended);
    expect(decoded.channels).toBe(2);
    expect(decoded.samples[0]?.length).toBe(2);
    expect(decoded.samples[1]?.length).toBe(2);
    expect(decoded.samples[0]?.[0]).toBeCloseTo(-0.5, 5);
    expect(decoded.samples[1]?.[1]).toBeCloseTo(-0.25, 5);
  });

  it("空 data 块解码为零长度声道", () => {
    const encoded = encodeWav([new Float32Array(0)], { sampleRate: SAMPLE_RATE, bitDepth: 16 });
    const header = readWavHeader(encoded);
    expect(header.dataLength).toBe(0);
    const decoded = decodeWav(encoded);
    expect(decoded.channels).toBe(1);
    expect(decoded.samples).toHaveLength(1);
    expect(decoded.samples[0]?.length).toBe(0);
  });

  it("TPDF 抖动后 16-bit 仍有界且往返误差 ≤ 2 LSB", () => {
    const mono = sine(0.05, 0.3);
    const bytes = encodeWav([mono], { sampleRate: SAMPLE_RATE, bitDepth: 16, dither: "tpdf" });
    const decoded = decodeWav(bytes);
    const channel = decoded.samples[0];
    if (!channel) {
      return;
    }
    for (let i = 0; i < mono.length; i += 1) {
      expect(Math.abs((channel[i] ?? 0) - (mono[i] ?? 0))).toBeLessThanOrEqual(2 / 32768);
    }
  });

  it("非法输入抛出类型化错误", () => {
    expect(() => readWavHeader(new Uint8Array(10))).toThrow();
    expect(() => readWavHeader(new Uint8Array(64).fill(65))).toThrow();
    expect(() => encodeWav([], { sampleRate: SAMPLE_RATE, bitDepth: 16 })).toThrow();
    expect(() =>
      encodeWav([new Float32Array(4), new Float32Array(4), new Float32Array(4)], {
        sampleRate: SAMPLE_RATE,
        bitDepth: 16,
      }),
    ).toThrow();
    expect(() =>
      encodeWav([new Float32Array(4), new Float32Array(5)], { sampleRate: SAMPLE_RATE, bitDepth: 16 }),
    ).toThrow();
    expect(() => encodeWav([new Float32Array(4)], { sampleRate: 0, bitDepth: 16 })).toThrow();
  });

  it("32-bit PCM 解码为非静音且数值正确", () => {
    const bytes = buildWav(1, 32, [-0.5, 0.5, 0.25, 0]);
    const header = readWavHeader(bytes);
    expect(header.audioFormat).toBe(1);
    expect(header.bitsPerSample).toBe(32);
    const decoded = decodeWav(bytes);
    const channel = decoded.samples[0];
    expect(channel).toBeDefined();
    if (!channel) {
      return;
    }
    expect(channel[0]).toBeCloseTo(-0.5, 6);
    expect(channel[1]).toBeCloseTo(0.5, 6);
    expect(channel[2]).toBeCloseTo(0.25, 6);
    expect(channel[3]).toBe(0);
  });

  it("24-bit float 被拒绝而不是误读", () => {
    expect(() => readWavHeader(buildWav(3, 24, [0.5]))).toThrow();
    expect(() => decodeWav(buildWav(3, 24, [0.5]))).toThrow();
  });

  it("WAVE_FORMAT_EXTENSIBLE PCM 24 解码", () => {
    const bytes = buildWav(1, 24, [-0.25, 0.25], true);
    const header = readWavHeader(bytes);
    expect(header.audioFormat).toBe(1);
    expect(header.bitsPerSample).toBe(24);
    const decoded = decodeWav(bytes);
    expect(decoded.samples[0]?.[0]).toBeCloseTo(-0.25, 5);
    expect(decoded.samples[0]?.[1]).toBeCloseTo(0.25, 5);
  });

  it("WAVE_FORMAT_EXTENSIBLE float32 解码", () => {
    const bytes = buildWav(3, 32, [0.5, -0.5], true);
    const header = readWavHeader(bytes);
    expect(header.audioFormat).toBe(3);
    const decoded = decodeWav(bytes);
    expect(decoded.samples[0]?.[0]).toBeCloseTo(0.5, 6);
    expect(decoded.samples[0]?.[1]).toBeCloseTo(-0.5, 6);
  });

  it("EXTENSIBLE 未知子格式被拒绝", () => {
    const bytes = buildWav(1, 24, [0.5], true);
    const view = new DataView(bytes.buffer);
    view.setUint32(44, 6, true);
    expect(() => decodeWav(bytes)).toThrow();
  });

  it("不支持 8-bit 头时拒绝解码", () => {
    const mono = sine(0.02, 0.3);
    const bytes = encodeWav([mono], { sampleRate: SAMPLE_RATE, bitDepth: 16, dither: "none" });
    const view = new DataView(bytes.buffer);
    view.setUint16(34, 8, true);
    expect(() => decodeWav(bytes)).toThrow();
  });
});
