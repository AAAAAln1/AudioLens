import { Mixer, bufferPacket, CAPACITY, type Packet } from "../../core/live/mix";
import type { Prepared } from "../../core/live/kernel";
import { capture } from "../../core/live/snapshot";
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof LiveProcessor): void;

type Control = {
  kind: "set" | "monitor" | "selected" | "mask" | "emergency" | "record" | "stop" | "scene" | "calibration";
  strips?: { prepared: Prepared; frame: number }[];
  index: number;
  prepared?: Prepared;
  state: Float64Array | undefined;
  id: number;
  frame: number;
  ok: boolean;
};
interface Slot {
  packet: Packet;
  transfer: Transferable[];
}
class LiveProcessor extends AudioWorkletProcessor {
  private readonly mix: Mixer;
  private stream!: MessagePort;
  private readonly pool: Slot[] = [];
  private readonly queue: (Control | undefined)[] = new Array(32);
  private readonly failure = { type: "gap", frame: 0, n: 0 };
  private readonly size = Math.ceil(sampleRate / 40);
  private frame = 0;
  private count = 0;
  private head = 0;
  private priority: Control | undefined;
  private recording = false;
  private armed = false;
  private stopped = false;
  private skipped = 0;
  constructor(options: { processorOptions: { module: WebAssembly.Module } }) {
    super();
    this.mix = new Mixer(options.processorOptions.module, sampleRate);
    const put = (packet: Packet) => {
      packet.n = 0;
      packet.peaks.fill(0);
      this.pool.push({ packet, transfer: [packet.block.buffer] });
    };
    for (let i = 0; i < Math.ceil((sampleRate * 2) / Math.min(CAPACITY, this.size)) + 8; i++) put(bufferPacket());
    this.port.onmessage = ({ data, ports }: MessageEvent<Control>) => {
      if (ports[0]) {
        this.stream = ports[0];
        this.stream.onmessage = ({ data }: MessageEvent<Packet>) => put(data);
        this.port.postMessage("ready");
        return;
      }
      if (data.kind === "emergency") {
        if (this.priority) this.port.postMessage(this.priority);
        this.priority = data;
      } else if (this.count < this.queue.length) {
        this.queue[(this.head + this.count) % this.queue.length] = data;
        this.count++;
      } else this.port.postMessage(data);
    };
    this.mix.mask = 15;
    this.mix.process([], 1);
    this.mix.mask = 0;
  }
  private active: Slot | undefined;
  private flush() {
    const slot = this.active;
    if (slot && slot.packet.n) {
      this.stream.postMessage(slot.packet, slot.transfer);
      this.active = undefined;
    }
  }
  private apply(m: Control) {
    const mix = this.mix;
    m.frame = this.frame;
    m.ok = true;
    switch (m.kind) {
      case "emergency":
        mix.emergency(m.index === 1);
        break;
      case "monitor":
        mix.listening = m.index;
        break;
      case "calibration":
        // 只在耳机总线的安全层之前更新。保留现有延迟，节目、录音和干轨均不经过补偿。
        m.ok = !!m.prepared && !this.armed && mix.buses[1]!.update(m.prepared);
        break;
      case "set":
        m.ok = !!m.prepared && mix.set(m.index, m.prepared);
        break;
      case "scene": {
        const strips = m.strips;
        if (!strips || strips.length !== 4) {
          m.ok = false;
          break;
        }
        for (let i = 0; i < 4; i++) {
          if (!mix.set(i, strips[i]!.prepared)) {
            // 预检和实时内核返回冲突时停止整图，禁止部分场景出声。
            mix.emergency(true);
            this.stopped = true;
            this.port.postMessage("fault");
            return;
          }
        }
        if (this.armed) {
          this.flush();
          for (let i = 0; i < 4; i++)
            if (mix.mask & (1 << i)) {
              strips[i]!.frame = this.frame;
              this.stream.postMessage(strips[i]);
            }
        }
        break;
      }
      case "selected":
        this.flush();
        mix.selected = m.index;
        break;
      case "mask":
        this.flush();
        mix.mask = m.index;
        break;
      case "record":
        this.flush();
        if (m.index !== 1) mix.endRecording();
        if (m.index === 1 && (!m.state || !capture(mix, m.state))) {
          m.ok = false;
          break;
        }
        this.armed = m.index !== 2;
        this.recording = m.index === 1;
        this.stream.postMessage(m);
        m.state = undefined;
        break;
      case "stop":
        this.flush();
        this.stopped = true;
        mix.emergency(true);
        break;
    }
    // 事件与 PCM 共用有序端口，避免主线程延迟造成停止后才到达的参数事件。
    if (m.ok && this.armed && (m.kind === "set" || m.kind === "emergency")) {
      this.flush();
      this.stream.postMessage(m);
    }
    this.port.postMessage(m);
  }
  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    if (this.priority) {
      this.apply(this.priority);
      this.priority = undefined;
    }
    if (this.count) {
      this.apply(this.queue[this.head]!);
      this.head = (this.head + 1) % this.queue.length;
      this.count--;
    }
    const n = outputs[0]?.[0]?.length ?? 0,
      m = this.mix;
    if (this.stopped) return false;
    if (!n || !m.process(inputs, n)) {
      this.port.postMessage("fault");
      return false;
    }
    if (m.listening >= 0 && !m.muted)
      for (let c = 0; c < 2; c++) {
        const out = outputs[0]![c]!,
          plane = m.buses[m.listening]!.planes[c + 4]!;
        for (let i = 0; i < n; i++) out[i] = plane[i]!;
      }
    if (m.mask && this.stream) {
      let pos = 0;
      while (pos < n) {
        if (!this.active) this.active = this.pool.pop();
        if (!this.active) {
          this.skipped += n - pos;
          if (this.recording) {
            this.failure.frame = this.frame + pos;
            this.failure.n = n - pos;
            this.recording = false;
            m.endRecording();
            this.armed = false;
            this.stream.postMessage(this.failure);
            this.port.postMessage("gap");
          }
          break;
        }
        const packet = this.active.packet;
        if (!packet.n) {
          packet.mask = m.mask;
          packet.selected = m.selected;
          packet.record = this.recording;
          packet.frame = this.frame + pos;
          packet.skipped = this.skipped;
        }
        const count = Math.min(CAPACITY - packet.n, n - pos);
        m.copy(packet, pos, count);
        pos += count;
        if (packet.n >= this.size || packet.n === CAPACITY) this.flush();
      }
    }
    this.frame += n;
    return true;
  }
}
registerProcessor("audiolens-live", LiveProcessor);
