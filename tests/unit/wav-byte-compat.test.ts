import { describe, expect, it, vi } from "vitest";
import { createPipelineExports } from "../../src/app/pipeline-export";
import type { PipelineState } from "../../src/app/pipeline-state";
import { decodeWavFrames, encodeWav, readWavHeader } from "../../src/core/audio/wav";

describe("WAV 字节兼容性", () => {
  // before 的双声道数据区，覆盖削波、半量化步长、负零与固定 TPDF 序列。
  const payloads = {
    16: "0080ff7f0080ff7f00c0ff3f000000000000000000000000004000c0ff7f0080ff7f0080",
    24: "000080ffff7f000080ffff7f0000c00000400000000100000000000000000100000000000000400000c0ffff7f000080ffff7f000080",
    32: "000080bf0000803f000080bf0000803f000000bf0000003f000080b300008033000000800000008000008033000080b30000003f000000bf0000803f000080bf0000803f000080bf",
  };

  it.each([16, 24, 32] as const)("%i 位交错数据逐字节一致", (bitDepth) => {
    const left = Float32Array.of(-2, -1, -0.5, -0.5 / 8388608, -0, 0.5 / 8388608, 0.5, 1, 2);
    let calls = 0;
    const random = vi.spyOn(Math, "random").mockImplementation(() => {
      calls += 1;
      return ((calls * 37) % 101) / 101;
    });
    try {
      const bytes = encodeWav([left, left.slice().reverse()], { sampleRate: 48000, bitDepth, dither: "tpdf" });
      expect(calls).toBe(bitDepth === 16 ? 36 : 0);
      expect(Buffer.from(bytes.subarray(44)).toString("hex")).toBe(payloads[bitDepth]);
    } finally {
      random.mockRestore();
    }
  });

  it("24 位分段读取保留符号并丢弃不完整尾帧", () => {
    const left = Float32Array.of(0, -1, -1 / 8388608, 0.5);
    for (const channels of [[left], [left, left.slice().reverse()]]) {
      const bytes = encodeWav(channels, { sampleRate: 48000, bitDepth: 24 }).subarray(0, -1);
      const decoded = decodeWavFrames(bytes, readWavHeader(bytes), 1, 10);
      expect(decoded).toEqual(channels.map((channel) => channel.slice(1, 3)));
    }
  });

  it("单声道导出不切片，下载内容独立于源数据", async () => {
    const mono = Float32Array.of(-1, 0.25, 0.5);
    const expected = encodeWav([mono, mono], { sampleRate: 48000, bitDepth: 24 });
    const slice = vi.spyOn(mono, "slice");
    const state = {
      processResult: { samples: [mono], sampleRate: 48000 },
      params: {},
      fileName: "a.wav",
    } as PipelineState;
    const download = vi.fn<(blob: Blob, fileName: string) => void>();
    createPipelineExports({ getState: () => state, download }).exportWav();
    expect(slice).not.toHaveBeenCalled();
    mono.fill(0);
    const [blob, name] = download.mock.calls[0]!;
    expect(name).toBe("a-audiolens.wav");
    expect(blob.type).toBe("audio/wav");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(expected);
  });
});
