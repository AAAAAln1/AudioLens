import worklet from "../../workers/live/processor.ts?worker&url";
import binary from "../../workers/live/audiolens_live.wasm?url";
import lock from "../../../config/live-dsp.json";
import { digest, type Take } from "../../core/live/segments";
import { LiveKernel, prepare } from "../../core/live/kernel";
import { MIX_WORDS } from "../../core/live/snapshot";
import type { Reading } from "../../core/live/analysis";
import { defaults, dictionary, type Patch } from "../../core/live/parameters";

interface Pending {
  resolve: (value: string) => void;
  reject: (e: Error) => void;
  timer: number;
}
export class WebGraph {
  private serial = 0;
  private pending = new Map<number, Pending>();
  private node?: AudioWorkletNode;
  private analyzer?: Worker;
  private ready = false;
  private validator?: LiveKernel;
  calibration: Patch | null = null;
  readonly context = new AudioContext({ latencyHint: "interactive" });
  readonly rate = this.context.sampleRate;
  saved: Take | null = null;
  buffer = 0;
  constructor(
    readonly onRead: (reading: Reading, recorded: number) => void,
    readonly onFailure: (code: string) => void,
  ) {}
  private fail(code: string) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error(code));
    }
    this.pending.clear();
    this.onFailure(code);
  }
  private send(fn: (id: number) => void, timeout = 5000) {
    const id = ++this.serial;
    return new Promise<string>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(Error("WRITE_STALL"));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        fn(id);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  private finish(id: number, value: string, ok = true) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(value);
    else entry.reject(Error("INVALID_PARAM"));
  }
  async open() {
    const ctx = this.context;
    if (!ctx.audioWorklet || ![44100, 48000, 96000].includes(ctx.sampleRate)) throw Error("UNSUPPORTED");
    const [response] = await Promise.all([
      fetch(binary, { signal: AbortSignal.timeout(15000) }),
      ctx.resume(),
      ctx.audioWorklet.addModule(worklet),
    ]);
    if (!response.ok) throw Error("UNSUPPORTED");
    const bytes = await response.arrayBuffer();
    if ((await digest(bytes)) !== lock.sha256) throw Error("INVALID_PARAM");
    const module = await WebAssembly.compile(bytes);
    this.validator = new LiveKernel(module, this.rate);
    const n = new AudioWorkletNode(ctx, "audiolens-live", {
      numberOfInputs: 4,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCountMode: "max",
      processorOptions: { module },
    });
    this.node = n;
    const worker = new Worker(new URL("../../workers/live/analysis.worker.ts", import.meta.url), { type: "module" });
    this.analyzer = worker;
    worker.onerror = () => this.fail("WRITE_STALL");
    worker.onmessage = ({ data }) => {
      if (data.kind === "reading") this.onRead(data.reading, data.recorded);
      else if (data.kind === "error") this.fail(data.code);
      else {
        if (data.take) this.saved = data.take;
        this.finish(data.id, "");
      }
    };
    n.onprocessorerror = () => this.fail("OVERLOAD");
    const channel = new MessageChannel();
    worker.postMessage({ kind: "init", rate: this.rate }, [channel.port1]);
    await this.send((id) => {
      n.port.onmessage = ({ data }) => {
        if (data === "ready") {
          this.ready = true;
          this.finish(id, "");
        } else if (typeof data === "string") this.fail(data === "gap" ? "WRITE_STALL" : "OVERLOAD");
        else if (data.kind !== "record" || !data.ok) this.finish(data.id, String(data.frame), data.ok);
      };
      n.port.postMessage(null, [channel.port2]);
      n.connect(ctx.destination);
    });
  }
  connect(source: AudioNode, index: number) {
    if (!this.ready || !this.node) throw Error("DEVICE_LOST");
    source.connect(this.node, 0, index);
  }
  control(
    kind: "monitor" | "mask" | "emergency" | "selected" | "record" | "set" | "stop",
    index: number,
    p?: Patch,
    edits?: Patch,
  ) {
    if (!this.ready || !this.node) throw Error("DEVICE_LOST");
    const prepared = p ? prepare(p, this.rate) : undefined;
    const state = kind === "record" && index === 1 ? new Float64Array(MIX_WORDS) : undefined;
    return this.send(
      (id) => this.node!.port.postMessage({ kind, index, id, prepared, edits, state, frame: 0, ok: false }),
      kind === "record" ? 15000 : 3000,
    );
  }
  scene(patches: Patch[]) {
    if (!this.ready || !this.node || !this.validator) throw Error("DEVICE_LOST");
    if (patches.length !== 4) throw Error("INVALID_PARAM");
    // 在主线程逐条用同版 WASM 预检。四路全部成功才发送一个消息，回调内不重新构造参数。
    const strips = Array.from(patches, (edits, index) => {
      if (!edits || Object.keys(edits).length !== dictionary.size) throw Error("INVALID_PARAM");
      if (edits.duck && edits.side) throw Error("ROUTE_CYCLE");
      const prepared = prepare(edits, this.rate);
      if (!this.validator!.update(prepared)) throw Error("INVALID_PARAM");
      return { kind: "set", index, prepared, edits, frame: 0 };
    });
    return this.send((id) => this.node!.port.postMessage({ kind: "scene", strips, id, frame: 0, ok: false }));
  }
  async calibrate(patch: Patch | null) {
    if (!this.ready || !this.node) throw Error("DEVICE_LOST");
    const values = patch ? { ...patch } : defaults();
    if (Object.keys(values).length !== dictionary.size || values["input.gainDb"]! > 0) throw Error("INVALID_PARAM");
    for (const [key, def] of dictionary) {
      if (!/^(?:input\.gainDb|pan|g10\.[0-9])$/.test(key) && values[key] !== def.default) throw Error("INVALID_PARAM");
    }
    const prepared = prepare(values, this.rate);
    if (!this.validator?.update(prepared)) throw Error("INVALID_PARAM");
    await this.send((id) => this.node!.port.postMessage({ kind: "calibration", id, frame: 0, ok: false, prepared }));
    this.calibration = patch ? values : null;
  }
  async clearCalibration() {
    if (this.calibration) await this.calibrate(null);
  }
  request(kind: string, args: object) {
    return this.send((id) => this.analyzer!.postMessage({ kind, id, ...args }));
  }
  observation(muted: boolean, paused: boolean, confirmedAt?: number) {
    if (!this.ready) return;
    if (confirmedAt !== undefined) this.analyzer!.postMessage({ kind: "device", confirmed: true, step: confirmedAt });
    this.analyzer!.postMessage({ kind: "muted", step: Number(muted) });
    this.analyzer!.postMessage({ kind: "paused", step: Number(paused) });
  }
  async close() {
    if (this.ready && this.context.state === "running") await this.control("stop", 0).catch(() => undefined);
    this.ready = false;
    this.node?.disconnect();
    this.node?.port.close();
    this.analyzer?.terminate();
    if (this.context.state !== "closed") await this.context.close();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error("DEVICE_LOST"));
    }
    this.pending.clear();
  }
}
