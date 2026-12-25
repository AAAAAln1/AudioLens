import { vi } from "vitest";

// jsdom 会话测试只替换媒体 Worker，将测试提供的短 WAV 当作抽取结果。
vi.mock("../../src/app/video-jobs", () => ({
  prewarmVideo: vi.fn(),
  async runVideoJob({ bytes }: { bytes: File }) {
    if (bytes.type !== "video/mp4" || bytes.name !== "Melodic Dubstep.mp4") throw new Error("样片类型或名称错误");
    const wav = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(bytes);
    });
    return { wav, probe: { hasVideo: false } };
  },
}));
