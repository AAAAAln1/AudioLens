/**
 * 可视化 Worker 消息接线：在模拟 Worker 作用域中验证 onmessage 绑定与 transferable 传输。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VisualWorkerResponse } from "../../src/workers/visual.worker";

interface FakeScope {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

/**
 * 生成正弦声道。
 *
 * @param hz 频率
 * @param seconds 时长
 * @returns 双声道
 */
function sine(hz: number, seconds = 0.05): Float32Array[] {
  const length = Math.floor(48000 * seconds);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / 48000);
  }
  return [samples, samples.slice()];
}

/**
 * 安装模拟 Worker 作用域。
 *
 * @param scope 作用域对象
 */
function installScope(scope: unknown): void {
  vi.stubGlobal("window", undefined);
  vi.stubGlobal("self", scope);
}

/**
 * 创建模拟作用域。
 *
 * @returns 作用域
 */
function createScope(): FakeScope {
  return { onmessage: null, postMessage: vi.fn() };
}

/**
 * 读取首次 postMessage 的参数。
 *
 * @param scope 作用域
 * @returns 消息与 transferable
 */
function firstPost(scope: FakeScope): { message: VisualWorkerResponse; transfer: Transferable[] | undefined } {
  const call = scope.postMessage.mock.calls[0] as [VisualWorkerResponse, Transferable[]?] | undefined;
  if (!call) {
    throw new Error("未调用 postMessage");
  }
  return { message: call[0], transfer: call[1] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("可视化 Worker 消息接线", () => {
  it("频谱图响应携带 frames 的 transferable", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/visual.worker");
    expect(typeof scope.onmessage).toBe("function");
    scope.onmessage?.({
      data: {
        type: "spectrogram",
        requestId: "wire-spec",
        samples: sine(1000),
        sampleRate: 48000,
        options: { fftSize: 2048, hopSize: 512 },
      },
    });
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
    const { message, transfer } = firstPost(scope);
    expect(message.type).toBe("spectrogram");
    expect(transfer).toHaveLength(1);
    expect(transfer?.[0]).toBeInstanceOf(ArrayBuffer);
  });

  it("频谱响应携带 values 的 transferable", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/visual.worker");
    scope.onmessage?.({
      data: {
        type: "spectrum",
        requestId: "wire-spectrum",
        samples: sine(2000),
        sampleRate: 48000,
        centerSample: 1200,
        fftSize: 2048,
      },
    });
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
    const { message, transfer } = firstPost(scope);
    expect(message.type).toBe("spectrum");
    expect(transfer).toHaveLength(1);
    expect(transfer?.[0]).toBeInstanceOf(ArrayBuffer);
  });

  it("错误响应不携带 transferable", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/visual.worker");
    scope.onmessage?.({
      data: {
        type: "spectrogram",
        requestId: "wire-bad",
        samples: sine(1000),
        sampleRate: 48000,
        options: { fftSize: 100, hopSize: 512 },
      },
    });
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
    const { message, transfer } = firstPost(scope);
    expect(message.type).toBe("error");
    expect(transfer).toBeUndefined();
  });

  it("self 缺少 postMessage 时不绑定 onmessage", async () => {
    const scope: Record<string, unknown> = {};
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/visual.worker");
    expect(scope["onmessage"]).toBeUndefined();
  });
});
