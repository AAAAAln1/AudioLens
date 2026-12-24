import {
  Transactions,
  validateGraph,
  type AudioEngine,
  type Command,
  type Snapshot,
  type State,
  type Recording,
  type Device,
} from "../../core/live/protocol";
import { defaults, type Patch } from "../../core/live/parameters";
import { initialEq } from "../../core/live/eqDraft";
import { switchOutput, liveCapabilities } from "./output";
import { createTake, type Take } from "../../core/live/segments";
import type { Reading } from "../../core/live/analysis";
import { storage, listTakes, reopen, exportProject } from "../../workers/live/store";
import { WebGraph } from "./graph";
import { Input, prepareSource, type SourceKind } from "./sources";
import { liveText } from "../../ui/i18n/catalog/live";

interface Edit {
  index: number;
  before: Patch;
  after: Patch;
  frame: string;
  source: string;
  scene?: { before: Patch[]; after: Patch[] };
}
export class LiveSession implements AudioEngine {
  validateGraph = validateGraph;
  state: State = "idle";
  recording: Recording = "off";
  private listeners = new Set<(snapshot: Snapshot) => void>();
  graph: WebGraph | null = null;
  private sequence = 0;
  private epoch = 0;
  private revision = 0;
  private owner = 0;
  private opening: Promise<void> | null = null;
  private transactions: Transactions[] = [];
  private pending: Input | null = null;
  private loading: symbol | null = null;
  private writing = false;
  private values = Array.from({ length: 4 }, defaults);
  readonly sessionId = crypto.randomUUID();
  sources: (Input | null)[] = [null, null, null, null];
  selected = 0;
  listening = -1;
  emergency = false;
  output = "";
  error = "";
  lastRead = 0;
  reading: Reading | null = null;
  recorded = 0;
  history: Edit[] = [];
  redo: Edit[] = [];
  dir?: FileSystemDirectoryHandle;
  saved: Take | null = null;
  // 只有当前音频图亲自完成的录音才能按本图警报帧定位，磁盘重开的工程不继承关联。
  recentTakeId = "";
  get current() {
    return this.sources[this.selected];
  }
  get rate() {
    return this.graph?.rate ?? 0;
  }
  get params() {
    return this.values[this.selected]!;
  }
  channel(index: number) {
    return this.values[index]!;
  }
  get mask() {
    return this.sources.reduce((mask, s, i) => mask + (s ? 1 << i : 0), 0);
  }
  getSnapshot(): Snapshot {
    return {
      state: this.state,
      recording: this.recording,
      emergency: this.emergency,
      epoch: this.epoch,
      revision: this.revision,
      params: { ...this.params },
      sessionId: this.sessionId,
    };
  }
  subscribe(fn: (snap: Snapshot) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  notify() {
    const s = this.getSnapshot();
    this.listeners.forEach((fn) => fn(s));
  }
  capabilities() {
    return liveCapabilities(this);
  }
  async listDevices(): Promise<Device[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.flatMap((d) =>
      d.kind === "videoinput" || !d.deviceId
        ? []
        : [{ id: d.deviceId, label: d.label || liveText.deviceHidden, kind: d.kind }],
    );
  }
  private async init() {
    const generation = ++this.owner;
    this.state = "preparing";
    this.notify();
    const graph = new WebGraph(
      (reading, count) => {
        if (generation !== this.owner) return;
        this.reading = reading;
        this.lastRead = performance.now();
        this.recorded = count;
        this.notify();
      },
      (code) => {
        if (generation !== this.owner) return;
        this.error = code;
        if (this.recording !== "off") this.recording = "recoverable";
        if (code === "OVERLOAD") {
          this.state = "faulted";
          this.listening = -1;
        }
        this.notify();
      },
    );
    this.graph = graph;
    try {
      await graph.open();
      if (generation !== this.owner) throw Error("DEVICE_LOST");
      this.rebuild();
      if (this.emergency) await graph.control("emergency", 1);
      this.state = "ready";
      this.notify();
    } catch (e) {
      await graph.close();
      if (this.graph === graph) {
        this.graph = null;
        this.state = "faulted";
        this.notify();
      }
      throw e;
    }
  }
  async open() {
    if (this.opening) return this.opening;
    if (this.state === "stopping") throw Error("DEVICE_BUSY");
    if (this.graph) {
      await this.graph.context.resume();
      return;
    }
    this.opening = this.init();
    try {
      await this.opening;
    } catch (error) {
      if (!this.graph && this.state === "preparing") {
        this.state = "faulted";
        this.notify();
      }
      throw error;
    } finally {
      this.opening = null;
    }
  }
  private rebuild() {
    this.epoch++;
    this.recentTakeId = "";
    this.revision = 0;
    this.transactions = this.values.map((v, i) => {
      const t = new Transactions(this.sessionId, this.epoch, this.rate, `input${i + 1}`);
      t.values = { ...v };
      return t;
    });
  }
  async select(i: number) {
    if (!Number.isInteger(i) || i < 0 || i >= 4) throw Error("INVALID_PARAM");
    await this.graph?.control("selected", i);
    this.selected = i;
    this.observe();
    this.reading = null;
    this.notify();
  }
  private observe(confirmed = false) {
    this.graph?.observation(
      this.emergency || !!this.params.mute,
      !!this.current?.media?.paused,
      confirmed ? (this.reading?.frame ?? 0) : undefined,
    );
  }
  async load(kind: SourceKind, file?: File, device?: string) {
    if (this.recording !== "off" || this.loading || this.pending || this.writing) throw Error("DEVICE_BUSY");
    const request = Symbol(),
      index = this.selected;
    this.loading = request;
    let stream;
    try {
      stream = await prepareSource(kind, () => this.open());
    } catch (error) {
      if (this.loading === request) this.loading = null;
      throw error;
    }
    const valid = this.loading === request;
    if (valid) this.loading = null;
    if (!valid || index !== this.selected || !this.graph || this.state === "stopping" || this.recording !== "off") {
      stream?.getTracks().forEach((t) => t.stop());
      throw Error("DEVICE_LOST");
    }
    const graph = this.graph,
      old = this.sources[index];
    const input = new Input(graph, kind, () => {
      if (this.sources[index] === input) void this.detach(index, true);
    });
    this.pending = input;
    try {
      await input.open(file, device, stream);
      if (this.pending !== input || graph !== this.graph) throw Error("DEVICE_LOST");
      await this.monitor(-1);
      graph.connect(input.gain, index);
      await input.media?.play();
      await graph.control("set", index, this.values[index]);
      await graph.control("mask", this.mask | (1 << index));
      if (
        this.pending !== input ||
        graph !== this.graph ||
        input.stream?.getAudioTracks().some((t) => t.readyState === "ended")
      )
        throw Error("DEVICE_LOST");
      old?.fade(0);
      input.fade(1);
      this.sources[index] = input;
      this.sources = [...this.sources];
      this.observe(true);
      const transport = () => {
        if (this.current === input) this.observe();
      };
      input.media?.addEventListener("play", transport);
      input.media?.addEventListener("pause", transport);
      if (old) window.setTimeout(() => old.close(), 25);
      this.rebuild();
      this.state = "running";
      this.history = [];
      this.redo = [];
      this.notify();
    } catch (e) {
      input.close();
      if (this.graph === graph && this.pending === input) await graph.control("mask", this.mask).catch(() => undefined);
      throw e;
    } finally {
      if (this.pending === input) this.pending = null;
    }
  }
  async detach(i: number, lost = false) {
    if (!lost && this.recording !== "off") throw Error("DEVICE_BUSY");
    this.sources[i]?.close();
    this.sources[i] = null;
    this.sources = [...this.sources];
    if (lost) {
      this.state = "degraded";
      this.error = "DEVICE_LOST";
      await this.graph?.request("device", { step: this.reading?.frame ?? 0 }).catch(() => undefined);
      if (this.recording === "active" || this.recording === "paused") await this.stopRecording().catch(() => undefined);
    }
    await this.monitor(-1);
    await this.graph?.control("mask", this.mask);
    if (!lost && !this.mask) this.state = "ready";
    this.reading = null;
    this.rebuild();
    this.notify();
  }
  async monitor(index: number) {
    if (![-1, 0, 1, 2].includes(index) || (index !== -1 && (!this.mask || this.emergency)))
      throw Error("INVALID_PARAM");
    await this.graph?.control("monitor", index);
    this.listening = index;
    this.notify();
  }
  async panic(on: boolean) {
    if (on) {
      this.emergency = true;
      this.notify();
    }
    await this.graph?.control("emergency", Number(on));
    this.emergency = on;
    this.observe();
    this.notify();
  }
  async sink(id: string) {
    if (this.writing) throw Error("REVISION_CONFLICT");
    this.writing = true;
    try {
      const next = await switchOutput(this, id, this.values);
      if (!next) return;
      this.values = next;
      this.history = [];
      this.redo = [];
      this.output = id;
      this.rebuild();
      this.notify();
    } finally {
      this.writing = false;
    }
  }
  async applyScene(patches: Patch[], remember = true) {
    const graph = this.graph,
      epoch = this.epoch,
      index = this.selected;
    if (!graph || !this.mask || this.pending) throw Error("DEVICE_LOST");
    if (this.writing || this.revision >= Number.MAX_SAFE_INTEGER) throw Error("REVISION_CONFLICT");
    const before = this.values.map((p) => ({ ...p })),
      after = patches.map((p) => ({ ...p }));
    this.writing = true;
    try {
      const frame = await graph.scene(after);
      if (graph !== this.graph || this.epoch !== epoch) throw Error("REVISION_CONFLICT");
      this.values = after;
      this.revision++;
      this.transactions.forEach((t, i) => {
        t.values = { ...after[i]! };
        t.revision = this.revision;
      });
      if (remember) {
        this.history = [
          ...this.history.slice(-255),
          { index, before: before[index]!, after: after[index]!, source: "混音场景", frame, scene: { before, after } },
        ];
        this.redo = [];
      }
      this.observe();
      this.notify();
    } finally {
      this.writing = false;
    }
  }
  async applyTransaction(c: Command) {
    if (this.writing) throw Error("REVISION_CONFLICT");
    const index = this.selected,
      t = this.transactions[index],
      graph = this.graph;
    if (!t || !graph) throw Error("DEVICE_LOST");
    t.revision = this.revision;
    this.writing = true;
    const receipt = await t
      .submit(c, (v, edits) => graph.control("set", index, v, edits))
      .finally(() => {
        this.writing = false;
      });
    if (this.transactions[index] !== t) throw Error("REVISION_CONFLICT");
    if (receipt.revision > this.revision) {
      this.revision = receipt.revision;
      this.values[index] = t.values;
      this.values = [...this.values];
      if (index === this.selected && Object.hasOwn(receipt.effectiveValues, "mute")) this.observe();
      this.notify();
    }
    return receipt;
  }
  async apply(patch: Patch, source = "手动", remember = true) {
    const index = this.selected,
      t = this.transactions[index];
    if (!t || !this.current) throw Error("DEVICE_LOST");
    const before = Object.fromEntries(Object.keys(patch).map((key) => [key, this.params[key]!]));
    const command = t.command(patch, `web-${++this.sequence}`);
    command.baseRevision = this.revision;
    const r = await this.applyTransaction(command);
    if (remember) {
      this.history = [
        ...this.history.slice(-255),
        { before, after: r.effectiveValues, frame: r.appliedFrame, index, source },
      ];
      this.redo = [];
    }
    this.notify();
    return r;
  }
  /** 拖动中的连续试听：走同一参数事务与保护链，但不写撤销栈。 */
  preview(patch: Patch, source = "拖动") {
    return this.apply(patch, source, false);
  }
  /** 整次拖动只记一步；仅记录真实变化过的键，撤销回到拖动起点。 */
  recordGesture(before: Patch, after: Patch, frame: string, source = "拖动") {
    const keys = Object.keys(after);
    if (!keys.length) return;
    const b: Patch = {},
      a: Patch = {};
    let changed = false;
    for (const key of keys) {
      const start = before[key] ?? this.params[key]!,
        end = after[key]!;
      b[key] = start;
      a[key] = end;
      if (start !== end) changed = true;
    }
    if (!changed) return;
    this.history = [...this.history.slice(-255), { index: this.selected, before: b, after: a, frame, source }];
    this.redo = [];
    this.notify();
  }
  async undo(forward = false) {
    const stack = forward ? this.redo : this.history,
      last = stack.at(-1);
    if (!last) return;
    if (last.index !== this.selected) await this.select(last.index);
    if (last.scene) await this.applyScene(forward ? last.scene.after : last.scene.before, false);
    else await this.apply(forward ? last.after : last.before, forward ? "重做" : "撤销", false);
    stack.pop();
    (forward ? this.history : this.redo).push(last);
    this.redo = [...this.redo];
    this.history = [...this.history];
    this.notify();
  }
  async startRecording() {
    if (!this.mask || !this.graph || this.pending || this.loading || this.writing || this.recording !== "off")
      throw Error("DEVICE_BUSY");
    this.recording = "arming";
    this.notify();
    try {
      const take = createTake("take-" + crypto.randomUUID(), this.rate, this.mask, this.epoch, this.values);
      if (this.graph.calibration) take.monitor = { scope: "headphones", params: { ...this.graph.calibration } };
      await this.graph.request("arm", { take, dir: this.dir });
      this.saved = null;
      this.recentTakeId = "";
      this.recorded = 0;
      await this.graph.control("record", 1);
      this.recording = "active";
    } catch (e) {
      this.recording = "off";
      throw e;
    } finally {
      this.notify();
    }
  }
  async pauseRecording() {
    if (!this.graph || !["paused", "active"].includes(this.recording)) throw Error("DEVICE_BUSY");
    const active = this.recording === "active";
    await this.graph.control("record", active ? 0 : 1);
    this.recording = active ? "paused" : "active";
    this.notify();
  }
  async stopRecording() {
    if (!this.graph || !["active", "paused"].includes(this.recording)) return;
    this.recording = "finalizing";
    this.notify();
    try {
      await this.graph.control("record", 2);
      this.saved = this.graph.saved;
      this.recording = this.saved?.status === "complete" ? "off" : "recoverable";
      this.recentTakeId = this.saved?.status === "complete" ? this.saved.id : "";
    } catch (e) {
      this.recording = "recoverable";
      throw e;
    } finally {
      this.notify();
    }
  }
  async list() {
    return listTakes(await storage(this.dir));
  }
  async files(tap: number) {
    if (!this.saved) throw Error("INCOMPLETE_SESSION");
    return (await reopen(await storage(this.dir), this.saved, tap)).volumes();
  }
  async export(target: FileSystemDirectoryHandle) {
    if (this.saved) await exportProject(await storage(this.dir), this.saved, target);
  }
  async remove(take: Take) {
    if (this.recording !== "off" || !/^take-[a-f\d-]+$/.test(take.id)) throw Error("INVALID_PARAM");
    await (await storage(this.dir)).removeEntry(take.id, { recursive: true });
    if (this.saved?.id === take.id) this.saved = null;
    if (this.recentTakeId === take.id) this.recentTakeId = "";
    this.notify();
  }
  async close() {
    if (this.state === "stopping") return;
    this.state = "stopping";
    this.notify();
    this.loading = null;
    this.pending?.close();
    this.pending = null;
    try {
      await this.stopRecording();
    } finally {
      this.owner++;
      this.sources.forEach((s) => s?.close());
      this.sources = [null, null, null, null];
      this.listening = -1;
      await this.graph?.close();
      this.graph = null;
      this.recentTakeId = "";
      if (this.output) {
        const flat = initialEq().current;
        this.values = this.values.map((p) => ({ ...p, ...flat }));
        this.history = [];
        this.redo = [];
      }
      this.output = "";
      this.recording = "off";
      this.recorded = 0;
      this.reading = null;
      this.state = "idle";
      this.notify();
    }
  }
}
