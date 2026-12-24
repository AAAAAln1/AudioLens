import { Analyzer } from "../../core/live/analysis";
import type { Packet } from "../../core/live/mix";
import type { Take } from "../../core/live/segments";
import type { Patch } from "../../core/live/parameters";
import { storage, Writer } from "./store";

type Request = {
  kind: "init" | "arm" | "trial" | "paused" | "device" | "muted" | "monitoring";
  confirmed?: boolean;
  id: number;
  rate: number;
  step: number;
  take: Take;
  dir?: FileSystemDirectoryHandle;
};
type Boundary = {
  type?: "gap";
  kind: "set" | "emergency" | "record";
  state?: Float64Array;
  edits?: Patch;
  frame: number;
  n: number;
  index: number;
  id: number;
};
let analyzer: Analyzer,
  writer: Writer | undefined,
  chain = Promise.resolve(),
  recorded = 0;
function errorCode(e: unknown) {
  if (e instanceof Error && e.message === "INCOMPLETE_SESSION") return e.message;
  if (e instanceof DOMException && e.name === "NotAllowedError") return "PERMISSION_DENIED";
  return e instanceof DOMException && e.name === "QuotaExceededError" ? "STORAGE_FULL" : "WRITE_STALL";
}
function enqueue(task: () => Promise<void>) {
  chain = chain.then(task).catch(async (e: unknown) => {
    const failed = writer;
    writer = undefined;
    self.postMessage({ kind: "error", code: errorCode(e) });
    await failed?.close(true).catch(() => undefined);
  });
}
async function control(m: Request) {
  if (m.kind === "arm") {
    if (writer) throw Error("WRITE_STALL");
    const w = new Writer(m.take);
    await w.start(await storage(m.dir));
    recorded = 0;
    writer = w;
  }
  self.postMessage({ kind: "done", id: m.id });
}
function listen(stream: MessagePort) {
  stream.onmessage = ({ data }: MessageEvent<Packet | Boundary>) => {
    if (data.type === "pcm") {
      const release = () => stream.postMessage(data, [data.block.buffer]);
      try {
        const reading = analyzer.push(data);
        if (data.record) recorded += data.n;
        self.postMessage({ kind: "reading", reading, recorded });
      } catch {
        self.postMessage({ kind: "error", code: "INCOMPLETE_SESSION" });
      }
      if (!data.record) {
        release();
        return;
      }
      enqueue(async () => {
        try {
          if (writer) await writer.push(data);
        } finally {
          release();
        }
      });
      return;
    }
    if (data.type === "gap") {
      analyzer.gap(data.frame, data.n);
      self.postMessage({ kind: "reading", reading: analyzer.snapshot(), recorded });
    }
    enqueue(async () => {
      if (!writer) throw Error("INCOMPLETE_SESSION");
      if (data.type === "gap") {
        writer.gap(data.frame, data.n);
        await writer.close(true);
        writer = undefined;
        self.postMessage({ kind: "error", code: "WRITE_STALL" });
        return;
      }
      if (data.kind === "set") {
        if (!data.edits) throw Error("INCOMPLETE_SESSION");
        writer.control({ frame: String(data.frame), kind: "patch", channel: data.index, values: data.edits });
        return;
      }
      if (data.kind === "emergency") {
        if (![0, 1].includes(data.index)) throw Error("INCOMPLETE_SESSION");
        writer.control({ frame: String(data.frame), kind: "emergency", channel: -1, muted: data.index === 1 });
        return;
      }
      if (data.kind !== "record" || ![0, 1, 2].includes(data.index)) throw Error("INCOMPLETE_SESSION");
      if (data.index === 1) {
        if (!data.state) throw Error("INCOMPLETE_SESSION");
        await writer.begin(data.frame, data.state);
      } else await writer.boundary(data.index === 0 ? "pause" : "stop", data.frame);
      if (data.index === 2) {
        const take = await writer.close();
        writer = undefined;
        self.postMessage({ kind: "done", id: data.id, take });
      } else self.postMessage({ kind: "done", id: data.id });
    });
  };
}
self.onmessage = ({ data, ports }: MessageEvent<Request>) => {
  if (data.kind === "init") {
    analyzer = new Analyzer(data.rate);
    listen(ports[0]!);
    return;
  }
  // 诊断控制不排在磁盘写入之后，避免慢写推迟掉线告警。
  if (data.kind === "arm") return enqueue(() => control(data));
  if (data.kind === "device") {
    analyzer.device(data.step, data.confirmed === true);
    self.postMessage({ kind: "reading", reading: analyzer.snapshot(), recorded });
  } else if (data.kind === "paused") analyzer.paused = !!data.step;
  else if (data.kind === "muted") analyzer.muted = !!data.step;
  else if (data.kind === "monitoring") analyzer.monitoring = !!data.step;
  else if (data.kind === "trial" && [-1, 0, 1, 2].includes(data.step)) analyzer.start(data.step);
  else return self.postMessage({ kind: "error", code: "INVALID_PARAM", id: data.id });
  if (data.id !== undefined) self.postMessage({ kind: "done", id: data.id });
};
