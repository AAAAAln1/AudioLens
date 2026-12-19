import { describe, expect, it } from "vitest";
import { VisualWorkerSession, type VisualWorkerResponse } from "../../src/workers/visual.worker";

/**
 * 生成正弦。
 *
 * @param hz 频率
 * @param seconds 时长
 * @returns 声道
 */
function sine(hz: number, seconds = 0.1): Float32Array[] {
  const length = Math.floor(48000 * seconds);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / 48000);
  }
  return [samples, samples.slice()];
}

describe("可视化 Worker 会话", () => {
  it("频谱图请求返回真实帧数据", async () => {
    const responses: VisualWorkerResponse[] = [];
    const session = new VisualWorkerSession((message) => responses.push(message));
    await session.handle({
      type: "spectrogram",
      requestId: "spec-1",
      samples: sine(1000),
      sampleRate: 48000,
      options: { fftSize: 2048, hopSize: 512 },
    });
    expect(responses).toHaveLength(1);
    const response = responses[0];
    expect(response?.type).toBe("spectrogram");
    if (response?.type === "spectrogram") {
      expect(response.data.fftSize).toBe(2048);
      expect(response.data.frameCount).toBeGreaterThan(0);
      expect(response.data.frames.length).toBe(response.data.frameCount * response.data.binCount);
    }
  });

  it("频谱请求返回 dB 数组", async () => {
    const responses: VisualWorkerResponse[] = [];
    const session = new VisualWorkerSession((message) => responses.push(message));
    await session.handle({
      type: "spectrum",
      requestId: "spectrum-1",
      samples: sine(2000),
      sampleRate: 48000,
      centerSample: 2400,
      fftSize: 2048,
    });
    const response = responses[0];
    expect(response?.type).toBe("spectrum");
    if (response?.type === "spectrum") {
      expect(response.values.length).toBe(1025);
      expect(Number.isFinite(response.values[0] ?? Number.NaN)).toBe(true);
    }
  });

  it("非法 FFT 长度返回类型化错误", async () => {
    const responses: VisualWorkerResponse[] = [];
    const session = new VisualWorkerSession((message) => responses.push(message));
    await session.handle({
      type: "spectrogram",
      requestId: "bad-1",
      samples: sine(1000),
      sampleRate: 48000,
      options: { fftSize: 100 as unknown as 2048, hopSize: 512 },
    });
    expect(responses[0]?.type).toBe("error");
    if (responses[0]?.type === "error") {
      expect(responses[0].code).toBe("DSP_INVALID_LENGTH");
    }
  });
});
