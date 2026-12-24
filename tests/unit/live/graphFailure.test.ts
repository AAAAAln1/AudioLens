import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebGraph } from "../../../src/app/live/graph";
import { calibrate } from "../../../src/app/live/output";
import { LiveSession } from "../../../src/app/live/session";
import { defaults } from "../../../src/core/live/parameters";

const wasm = readFileSync("src/workers/live/audiolens_live.wasm");
const sink = "fixture-headphones";
class Port {
  peer!: Port;
  onmessage?: (event: { data: unknown; ports: Port[] }) => void;
  postMessage(data: unknown, transfer: (ArrayBuffer | Port)[] = []) {
    this.peer.onmessage?.({
      data: structuredClone(data, { transfer: transfer.filter((x) => x instanceof ArrayBuffer) }),
      ports: [],
    });
  }
  close() {}
}
class Channel {
  port1 = new Port();
  port2 = new Port();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}
afterEach(() => vi.unstubAllGlobals());

function context(rate = 48000) {
  const value = {
    sampleRate: rate,
    sinkId: sink,
    state: "running",
    audioWorklet: { addModule: vi.fn() },
    resume: vi.fn(),
    close: vi.fn(async () => {
      value.state = "closed";
    }),
    destination: {},
  };
  return value;
}

function install(
  options: { response?: Response; workerError?: boolean; processorError?: boolean; reply?: boolean } = {},
) {
  const ctx = context();
  const worker = {
    onmessage: vi.fn(),
    onerror: undefined as (() => void) | undefined,
    postMessage: vi.fn(),
    terminate: vi.fn(),
  };
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("sampleRate", 48000);
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        return ctx;
      }
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => options.response ?? new Response(wasm)),
  );
  vi.stubGlobal("MessageChannel", Channel);
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port: Port;
      onprocessorerror?: () => void;
      constructor() {
        this.port = new Channel().port1;
        this.port.peer.onmessage = ({ data }) => {
          if (options.reply !== false && data && typeof data === "object" && "id" in data)
            this.port.onmessage?.({ data: { ...data, ok: true }, ports: [] });
        };
        queueMicrotask(() => this.port.onmessage?.({ data: "ready", ports: [] }));
        if (options.processorError) queueMicrotask(() => this.onprocessorerror?.());
      }
      connect() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "Worker",
    class {
      onmessage!: (event: { data: unknown }) => void;
      onerror?: () => void;
      constructor() {
        if (options.workerError) queueMicrotask(() => this.onerror?.());
      }
      postMessage = worker.postMessage;
      terminate = worker.terminate;
    },
  );
  return { ctx, worker };
}

describe("WebGraph 失败边界", () => {
  it.each([[8000], [22050], [32000]])("不支持的采样率 %s 在准备阶段拒绝", async (rate) => {
    install();
    const graph = new WebGraph(vi.fn(), vi.fn());
    Object.defineProperty(graph.context, "sampleRate", { value: rate });
    await expect(graph.open()).rejects.toThrow("UNSUPPORTED");
    expect(graph.context.close).not.toHaveBeenCalled();
  });

  it("网络响应失败、摘要不符和非有限超时参数均不创建图", async () => {
    install({ response: new Response("broken", { status: 503 }) });
    const graph = new WebGraph(vi.fn(), vi.fn());
    await expect(graph.open()).rejects.toThrow("UNSUPPORTED");
    expect(() => graph.connect({} as AudioNode, 0)).toThrow("DEVICE_LOST");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(wasm).map((v, i) => (i ? v : v ^ 1)))),
    );
    const second = new WebGraph(vi.fn(), vi.fn());
    await expect(second.open()).rejects.toThrow("INVALID_PARAM");
  });

  it("输入参数、未打开连接和关闭后请求都拒绝，不访问系统采集", async () => {
    install();
    const graph = new WebGraph(vi.fn(), vi.fn());
    const source = { connect: vi.fn() } as unknown as AudioNode;
    expect(() => graph.connect(source, -1)).toThrow("DEVICE_LOST");
    expect(() => graph.control("set", 0, { ...defaults(), bass: NaN })).toThrow("DEVICE_LOST");
    await graph.close();
    expect(graph.context.close).toHaveBeenCalledOnce();
    expect(() => graph.connect(source, 0)).toThrow("DEVICE_LOST");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("控制回执超时只拒绝当前事务，队列错误和处理器错误通知一次", async () => {
    const failure = vi.fn();
    install({ workerError: true, processorError: true, reply: false });
    const graph = new WebGraph(vi.fn(), failure);
    await graph.open();
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(failure).toHaveBeenCalledWith("WRITE_STALL");
    expect(failure).toHaveBeenCalledWith("OVERLOAD");
    await graph.close();
    const second = new WebGraph(vi.fn(), vi.fn());
    install({ reply: false });
    await second.open();
    await expect(second.control("stop", 0)).rejects.toThrow("WRITE_STALL");
    await second.close();
  });

  it("校准提交后端点改变时回滚耳机校准并静音监听", async () => {
    install({ reply: false });
    const graph = new WebGraph(vi.fn(), vi.fn());
    await graph.open();
    const session = new LiveSession();
    session.graph = graph;
    session.output = sink;
    session.listening = 1;
    vi.spyOn(graph, "calibrate").mockImplementation(async (patch) => {
      graph.calibration = patch;
    });
    vi.spyOn(graph, "clearCalibration").mockImplementation(async () => {
      graph.calibration = null;
    });
    vi.spyOn(session, "monitor").mockImplementation(async (index) => {
      session.listening = index;
    });
    const pending = calibrate(session, { ...defaults(), pan: 1 });
    Object.defineProperty(graph.context, "sinkId", { value: "other-output", writable: true });
    await expect(pending).rejects.toThrow("DEVICE_LOST");
    expect(graph.calibration).toBeNull();
    expect(session.listening).toBe(-1);
    await graph.close();
  });

  it("关闭会清理分析器、节点和所有未完成事务", async () => {
    const onFailure = vi.fn();
    const { worker } = install();
    const graph = new WebGraph(vi.fn(), onFailure);
    await graph.open();
    const pending = graph.request("fixture", {});
    await graph.close();
    await expect(pending).rejects.toThrow("DEVICE_LOST");
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });
});
