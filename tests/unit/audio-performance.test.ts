import { describe, expect, it } from "vitest";
import { MemoryAudioSource } from "../../src/core/audio/AudioSource";
import { resample } from "../../src/core/audio/resample";
import { cascade, highPass, lowPass } from "../../src/core/dsp/biquad";
import { istft, stft } from "../../src/core/dsp/stft";
import { measure } from "../../src/core/measure";
import { measureStereo } from "../../src/core/measure/stereo";
import { measureStereoBand } from "../../src/core/measure/stereo-band";
import { StreamingFrameSource } from "../../src/core/measure/streaming-frames";
import { StreamingResampler } from "../../src/core/measure/streaming-resampler";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import { renderBlock } from "../../src/core/process/chunk-stages/eq-stage";
import { processProduct } from "../../src/core/process/product-chain";

function signal(length: number): Float32Array {
  return Float32Array.from({ length }, (_, i) => (i % 997 === 0 ? 0.999 : Math.sin(i / 5) * Math.sin(i / 100)));
}

describe("立体声频段缓冲复用", () => {
  it.each([8000, 44100, 48000, 192000])("%i Hz 各段与逐级串联一致且输入未被覆盖", (rate) => {
    const left = Float64Array.from({ length: 4799 }, (_, i) => Math.sin(i / 13) / 3);
    const right = signal(4801);
    const initial = [left.slice(), right.slice()];
    const result = measureStereoBand([left, right], rate);
    const split = Math.min(4000, rate / 2 - 500);
    const low = lowPass(rate, 200, 0.7071);
    const mid = highPass(rate, 200, 0.7071);
    const top = lowPass(rate, split, 0.7071);
    const high = highPass(rate, split, 0.7071);
    const sections = { low: [low, low], mid: [mid, mid, top, top], high: [high, high] };
    for (const band of ["low", "mid", "high"] as const) {
      const channels = initial.map((channel) => cascade(channel, sections[band]));
      const reference = measureStereo(channels);
      expect(result[band].correlation).toBe(reference.correlation);
      expect(result[band].widthDb).toBe(reference.sideMidDb);
      expect(result[band].phaseRisk).toBe(reference.correlation < 0.3);
    }
    expect([left, right]).toEqual(initial);
  });
});

describe("流式帧历史", () => {
  it.each([true, false])("保留重叠区，逐帧对齐整段数据，strict=%s", (strict) => {
    const input = signal(1024 * 256 + 19);
    const fftSize = 2048;
    const hopSize = 512;
    const padLeft = strict ? 0 : 1536;
    const padRight = strict ? 0 : fftSize;
    let count = 0;
    const source = new StreamingFrameSource(
      { fftSize, hopSize, padLeft, padRight, strict },
      input.length,
      (frame, index) => {
        expect(index).toBe(count++);
        const start = index * hopSize - padLeft;
        for (let i = 0; i < fftSize; i += 1) {
          if (frame[i] !== (input[start + i] ?? 0)) throw new Error(`帧 ${index} 样点 ${i} 不一致`);
        }
      },
    );
    for (let i = 0; i < input.length; i += 1117) {
      source.push(input.subarray(i, i + 1117));
      source.push(new Float32Array());
      expect(source["buffer"].buffer.byteLength).toBeLessThan(fftSize * Float64Array.BYTES_PER_ELEMENT);
    }
    source.finish();
    expect(source["buffer"].byteLength).toBe(0);
    expect(count).toBe(
      strict
        ? Math.floor((input.length - fftSize) / hopSize) + 1
        : Math.ceil((input.length + padLeft + padRight) / hopSize),
    );
  });

  it.each([8000, 32000, 44100, 88200, 96000, 192000])("%i Hz 非规则分块重采样保持舍入和尾部", (rate) => {
    const input = signal(5555);
    const target = 48000;
    const ref = resample(input, rate, target);
    const stream = new StreamingResampler(rate, target);
    const parts: Float32Array[] = [];
    for (let i = 0; i < input.length; i += 137) parts.push(stream.push(input.subarray(i, i + 137)));
    parts.push(stream.finish());
    const output = new Float32Array(stream.outputLength);
    let offset = 0;
    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
    }
    expect(offset).toBe(Math.ceil((input.length + 1) / (rate / target)));
    expect(Buffer.from(output.buffer, 0, ref.byteLength).equals(Buffer.from(ref.buffer))).toBe(true);
    expect(stream.finish()).toHaveLength(0);
  });
});

describe("频域和收敛重放", () => {
  it.each([2048, 4096, 8192])("%i 点 EQ 与 STFT 整段参考实现逐字节一致", (size) => {
    const gains = Float64Array.from({ length: size / 2 + 1 }, (_, k) => 1.2 - k / size);
    const channels = [signal(size + 133), signal(31), new Float32Array(0)];
    const rendered = renderBlock(channels, gains, size);
    channels.forEach((channel, index) => {
      const data = stft(channel, size);
      for (const { real, imag } of data.frames) {
        for (let k = 0; k < size; k += 1) {
          const gain = gains[Math.min(k, size - k)]!;
          real[k] = real[k]! * gain;
          imag[k] = imag[k]! * gain;
        }
      }
      expect(Buffer.from(rendered[index]!.buffer).equals(Buffer.from(istft(data).buffer))).toBe(true);
    });
  });

  it.each([44100, 48000])("%i Hz 密集链重放与逐遍读取的结果、阶段和尾块一致", async (rate) => {
    const channels = [signal(32603), signal(32603).reverse()];
    const original = channels.map((c) => c.slice());
    const metricsBefore = measure(channels, rate);
    let params = createDefaultState();
    for (const id of ["denoise", "dereverb", "deEsser", "saturation", "transient", "dynamicEq", "stereo"]) {
      params = setValue(params, `${id}.enabled`, true, "user", null);
    }
    params = setValue(params, "transient.attackDb", 2, "user", null);
    const render = async (input: Float32Array[] | MemoryAudioSource) => {
      const events: string[] = [];
      const { samples, ...result } = await processProduct(input, rate, params, {
        metricsBefore,
        chunkSamples: 3203,
        onStage: (info) => events.push(`${info.stageName}/${info.completedStages}`),
      });
      return { samples, result, events };
    };
    const replay = await render(channels);
    const reference = await render(new MemoryAudioSource(original, rate, "reference"));
    expect(replay.events).toEqual(reference.events);
    expect(replay.result).toEqual(reference.result);
    for (let c = 0; c < channels.length; c += 1) {
      expect(Buffer.from(channels[c]!.buffer).equals(Buffer.from(original[c]!.buffer))).toBe(true);
      expect(Buffer.from(replay.samples[c]!.buffer).equals(Buffer.from(reference.samples[c]!.buffer))).toBe(true);
    }
  });
});
