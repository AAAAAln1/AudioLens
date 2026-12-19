/**
 * 测量/处理 Worker 的消息接线：模拟 Worker 作用域，验证 onmessage 绑定与响应传输。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultState } from "../../src/core/params/defaults";
import type { MeasureResponse } from "../../src/workers/measure.worker";
import type { ProcessWorkerResponse } from "../../src/workers/process.worker";

interface FakeScope {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
}

/**
 * 生成短正弦声道。
 *
 * @param hz 频率
 * @param seconds 时长
 * @returns 双声道
 */
function sine(hz: number, seconds = 0.05): Float32Array[] {
  const length = Math.floor(48000 * seconds);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = 0.3 * Math.sin((2 * Math.PI * hz * i) / 48000);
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("测量 Worker 接线", () => {
  it("返回真实测量结果且不携带 transferable", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/measure.worker");
    expect(typeof scope.onmessage).toBe("function");
    scope.onmessage?.({
      data: { type: "measure", requestId: "measure-wire", samples: sine(440), sampleRate: 48000 },
    });
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
    const call = scope.postMessage.mock.calls[0] as [MeasureResponse, Transferable[]?] | undefined;
    expect(call?.[0].type).toBe("result");
    expect(call?.[1]).toBeUndefined();
    if (call?.[0].type === "result") {
      expect(call[0].measurement.sampleRate).toBe(48000);
    }
  });

  it("非法采样返回类型化错误", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/measure.worker");
    scope.onmessage?.({
      data: { type: "measure", requestId: "measure-bad", samples: [], sampleRate: 48000 },
    });
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
    const call = scope.postMessage.mock.calls[0] as [MeasureResponse] | undefined;
    expect(call?.[0].type).toBe("error");
  });

  it("self 缺少 postMessage 时不绑定", async () => {
    const scope: Record<string, unknown> = {};
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/measure.worker");
    expect(scope["onmessage"]).toBeUndefined();
  });
});

describe("处理 Worker 接线", () => {
  it("中止未知请求返回 aborted 且无 transferable", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/process.worker");
    scope.onmessage?.({ data: { type: "abort", requestId: "unknown-1" } });
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
    const call = scope.postMessage.mock.calls[0] as [ProcessWorkerResponse, Transferable[]?] | undefined;
    expect(call?.[0].type).toBe("aborted");
    expect(call?.[1]).toEqual([]);
  });

  it("处理请求返回 result 并转移输出缓冲", async () => {
    const scope = createScope();
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/process.worker");
    scope.onmessage?.({
      data: {
        type: "process",
        requestId: "process-wire",
        samples: sine(440),
        sampleRate: 48000,
        params: createDefaultState(),
      },
    });
    await vi.waitFor(
      () => {
        const hasResult = scope.postMessage.mock.calls.some((entry) => {
          const message = (entry as [ProcessWorkerResponse])[0];
          return message.type === "result";
        });
        expect(hasResult).toBe(true);
      },
      { timeout: 15000 },
    );
    const resultCall = scope.postMessage.mock.calls.find((entry) => {
      const message = (entry as [ProcessWorkerResponse])[0];
      return message.type === "result";
    }) as [ProcessWorkerResponse, Transferable[]] | undefined;
    expect(resultCall?.[1]).toHaveLength(2);
  }, 30000);

  it("self 缺少 postMessage 时不绑定", async () => {
    const scope: Record<string, unknown> = {};
    installScope(scope);
    vi.resetModules();
    await import("../../src/workers/process.worker");
    expect(scope["onmessage"]).toBeUndefined();
  });
});
