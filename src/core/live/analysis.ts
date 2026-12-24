import { fftRealInto, hann } from "../dsp/fft";
import { CAPACITY, type Packet } from "./mix";
import type { Patch } from "./parameters";
import { ClipDetector, Watcher } from "./alerts";
export { alerts, Watcher, type Alarm } from "./alerts";

const db = (power: number) => (power > 0 ? 10 * Math.log10(power) : null);
function median(v: number[]) {
  v.sort((a, b) => a - b);
  return (v[Math.floor((v.length - 1) / 2)]! + v[Math.floor(v.length / 2)]!) / 2;
}
const SIZE = 2048;
const windowFn = hann(SIZE);
class Weight {
  private a = 0;
  private b = 0;
  constructor(private readonly c: number[]) {}
  step(x: number) {
    const v = this.c,
      y = x * v[0]! + this.a;
    this.a = x * v[1]! - y * v[3]! + this.b;
    this.b = x * v[2]! - y * v[4]!;
    return y;
  }
}
/** BS.1770 预滤波及 RLB。三秒滑动能量只保留固定长度的环形数组。 */
function weight(rate: number) {
  const k = Math.tan((Math.PI * 1681.974450955533) / rate),
    u = 10 ** (3.999843853973347 / 20),
    v = u ** 0.4996667741545416;
  const q = k / 0.7071752369554196,
    d = 1 + q + k * k;
  const shelf = new Weight([
    (u + v * q + k * k) / d,
    (2 * (k * k - u)) / d,
    (u - v * q + k * k) / d,
    (2 * (k * k - 1)) / d,
    (1 - q + k * k) / d,
  ]);
  const a = Math.tan((Math.PI * 38.13547087602444) / rate),
    b = a / 0.5003270373238773,
    f = 1 + b + a * a;
  const hp = new Weight([1, -2, 1, (2 * (a * a - 1)) / f, (1 - b + a * a) / f]);
  return (x: number) => hp.step(shelf.step(x));
}
class Meter {
  private readonly wave = new Float32Array(SIZE);
  private readonly real = new Float64Array(SIZE);
  private readonly imag = new Float64Array(SIZE);
  private readonly energies: Float64Array;
  private readonly filter: (v: number) => number;
  private count = 0;
  private total = 0;
  private hold = 0;
  private clip = 0;
  constructor(readonly rate: number) {
    this.energies = new Float64Array(rate * 3);
    this.filter = weight(rate);
  }
  push(block: Float32Array, offset: number, n: number) {
    let power = 0,
      peak = 0,
      clipped = false;
    for (let j = 0; j < n; j++) {
      const x = block[offset + j]!,
        p = this.filter(x) ** 2,
        i = this.count % this.energies.length;
      this.total += p - this.energies[i]!;
      this.energies[i] = p;
      this.wave[this.count % SIZE] = x;
      this.count++;
      peak = Math.max(peak, Math.abs(x));
      power += x * x;
      this.clip = Math.abs(x) >= 0.999 ? this.clip + 1 : 0;
      if (this.clip >= 3) clipped = true;
    }
    this.hold = Math.max(peak, this.hold * 0.989);
    for (let i = 0; i < SIZE; i++) this.real[i] = this.wave[(i + this.count) % SIZE]! * windowFn[i]!;
    fftRealInto(this.real.slice(), this.real, this.imag);
    let bin = 0,
      max = 0;
    const spectrum = Array<number>(32).fill(0);
    for (let j = 1; j < SIZE / 2; j++) {
      const p = this.real[j]! ** 2 + this.imag[j]! ** 2;
      if (p > max) {
        max = p;
        bin = j;
      }
      const index = Math.min(31, Math.floor(Math.log2(j) * 3.2));
      spectrum[index] = Math.max(spectrum[index]!, (Math.sqrt(p) * 4) / SIZE);
    }
    return {
      signal: peak ? "signal" : "silence",
      levelDb: db(power / n),
      peakDb: db(peak * peak),
      holdDb: db(this.hold * this.hold),
      clipped,
      spectrum,
      frequency: bin ? (bin * this.rate) / SIZE : null,
      weighted: this.count >= this.energies.length ? Math.max(0, this.total) / this.energies.length : null,
    };
  }
}
export interface Observation {
  clipped?: boolean;
  power: number;
  peak: number;
  speech: boolean;
  low: number;
  high: number;
}
export function measure(samples: Float32Array, rate: number): Observation {
  if (!samples.length || !Number.isFinite(rate) || rate <= 0) throw Error("INVALID_PARAM");
  let run = 0,
    clipped = false;
  let power = 0,
    peak = 0,
    low = 0,
    high = 0,
    slow = 0,
    fast = 0;
  const a = 1 - Math.exp((-2 * Math.PI * 160) / rate),
    b = 1 - Math.exp((-2 * Math.PI * 3800) / rate);
  for (const x of samples) {
    if (!Number.isFinite(x)) throw Error("INVALID_PARAM");
    run = Math.abs(x) >= 0.999 ? run + 1 : 0;
    if (run >= 3) clipped = true;
    power += x * x;
    peak = Math.max(peak, Math.abs(x));
    slow += (x - slow) * a;
    fast += (x - fast) * b;
    low += slow * slow;
    high += (x - fast) ** 2;
  }
  // 能量、带宽和短时周期性联合判定，无法识别的窗口不计入讲话时长。
  let corr = 0;
  if (power > samples.length * 1e-7 && low < power * 0.93 && high < power * 0.65) {
    for (let lag = Math.floor(rate / 420); lag < Math.min(samples.length * 0.72, rate / 75); lag += 3) {
      let sum = 0,
        l = 0,
        r = 0;
      for (let i = lag; i < samples.length; i += 4) {
        const x = samples[i]!,
          y = samples[i - lag]!;
        sum += x * y;
        l += x * x;
        r += y * y;
      }
      corr = Math.max(corr, sum / Math.sqrt(l * r + 1e-24));
    }
  }
  return {
    clipped,
    power: power / samples.length,
    peak,
    speech: corr > 0.5,
    low: low / samples.length,
    high: high / samples.length,
  };
}
export function recommend(frames: Observation[]) {
  if (frames.length !== 750) throw Error("INCOMPLETE_SESSION");
  if (
    frames.some(
      (f) => [f.power, f.peak, f.low, f.high].some((v) => !Number.isFinite(v) || v < 0) || (f.power > 0 && !f.peak),
    )
  )
    throw Error("试音数据无效，请重新测量");
  const quiet = frames.slice(0, 150),
    floor = median(quiet.map((f) => f.power));
  const valid = (f: Observation) => f.speech && f.power > floor * 10 ** 0.6;
  const normal = frames.slice(150, 550).filter(valid),
    loud = frames.slice(550).filter(valid);
  if (frames.some((f) => f.clipped ?? f.peak >= 0.999)) throw Error("输入已削波，请降低物理增益后重录");
  const levels = [0, 50, 100].map((i) => median(quiet.slice(i, i + 50).map((f) => f.power)));
  if (Math.max(...levels) >= Math.max(1e-10, Math.min(...levels)) * 10 ** 0.6)
    throw Error("环境噪声改变，请在稳定环境重新测量");
  if (normal.length < 150 || loud.length < 50) throw Error("有效讲话不足，请靠近麦克风并重录正常和提高音量两段");
  const avg = (k: "power" | "low" | "high") => normal.reduce((v, f) => v + f[k], 0) / normal.length;
  const rms = db(avg("power"))!,
    peak = 20 * Math.log10(Math.max(...frames.slice(550).map((f) => f.peak)));
  const gain = Math.floor(Math.min(9, -20 - rms, -6 - peak) * 10) / 10;
  if (gain < -9) throw Error("提高音量后余量不足，请降低设备增益重试");
  const patch: Patch = { "input.gainDb": Math.max(-9, gain) };
  if (floor > 1e-6) patch.noise = Math.min(12, Math.round(60 + db(floor)!));
  if (avg("low") > avg("power") * 0.4) {
    patch.hpfOn = 1;
    patch.hpf = 80;
  }
  return {
    patch,
    noise: db(floor),
    rms,
    snr: floor && avg("power") > floor ? db((avg("power") - floor) / floor) : null,
    peak,
    ratio: normal.length / 400,
    low: db(avg("low")),
    high: db(avg("high")),
    dynamic: peak - rms,
    headroom: -peak,
    rule: "live-1.1",
  };
}
export class Analyzer {
  readonly monitor: Watcher;
  private meters: Meter[];
  private next = -1;
  private selected = -1;
  private speechFrame: Float32Array;
  private rightFrame: Float32Array;
  private clips = [new ClipDetector(0), new ClipDetector(5)];
  private runs = [0, 0];
  private windowClipped = false;
  private available = false;
  private skipped = 0;
  private explicitGap = false;
  private confirmed = false;
  private sent = 0;
  private suspended = false;
  muted = false;
  monitoring = true;
  private offset = 0;
  private audition: Observation[] | null = null;
  private noise: number | null = null;
  private result: ReturnType<typeof recommend> | null = null;
  private failure = "";
  paused = false;
  constructor(readonly rate: number) {
    if (!Number.isInteger(rate) || rate < 8000 || rate > 384000) throw Error("INVALID_PARAM");
    this.monitor = new Watcher(rate);
    this.meters = [];
    this.speechFrame = new Float32Array(Math.round(rate * 0.02));
    this.rightFrame = new Float32Array(this.speechFrame.length);
  }
  start(step: number) {
    if (![-1, 0, 1, 2].includes(step)) throw Error("INVALID_PARAM");
    this.failure = "";
    this.result = null;
    this.audition = step === -1 ? null : (this.audition ?? []).slice(0, [0, 150, 550][step] ?? 0);
    this.resetWindow();
  }
  private resetWindow() {
    this.offset = 0;
    this.runs.fill(0);
    this.windowClipped = false;
  }
  private invalidate(reason: string) {
    if (!this.audition) return;
    this.start(0);
    this.failure = reason;
  }
  private resetInput(frame: number, detached = false) {
    this.monitor.interrupt([0, 1, 3, 4, 5], frame, detached);
    this.resetWindow();
    this.clips = [new ClipDetector(0), new ClipDetector(5)];
    this.meters = [];
  }
  device(frame: number, confirmed = false) {
    this.confirmed = confirmed;
    this.noise = null;
    this.resetInput(frame, true);
    this.invalidate("设备已变化，请确认输入并从静音段重新试音");
    if (!confirmed) this.monitor.update(2, true, frame, "采集轨道已结束或读流失败");
  }
  gap(frame: number, n: number, evidence = `缺失 ${n} 帧`) {
    this.explicitGap = true;
    this.resetInput(frame);
    this.monitor.interrupt([2], frame);
    this.monitor.update(6, true, frame, evidence, false, frame + n);
    this.next = frame + n;
    if (this.audition && this.audition.length < 750) this.invalidate("音频中断，请检查输入后从静音段重新试音");
  }
  private window(end: number) {
    const left = measure(this.speechFrame, this.rate);
    const right = measure(this.rightFrame, this.rate);
    // 取能量较大的声道，避免反相抵消，同时保留任一声道的峰值及连续削波。
    const f = right.power > left.power ? right : left;
    f.peak = Math.max(left.peak, right.peak);
    f.clipped = this.windowClipped;
    this.windowClipped = false;
    const level = db(f.power) ?? -Infinity;
    const start = end - this.speechFrame.length;
    const w = this.monitor;
    w.window(start, end, level, f.speech, this.noise);
    if (!this.audition || this.failure || this.audition.length >= 750) return;
    this.audition.push(f);
    if (this.audition.length !== 750) return;
    try {
      this.result = recommend(this.audition);
      this.noise = this.result.noise;
      w.interrupt([3, 4], end, true);
    } catch (e) {
      this.failure = (e as Error).message;
    }
  }
  push(packet: Packet) {
    const { frame, n, block, selected } = packet;
    if (
      !Number.isSafeInteger(frame) ||
      frame < 0 ||
      !Number.isSafeInteger(frame + n) ||
      !Number.isInteger(n) ||
      n <= 0 ||
      n > CAPACITY ||
      !Number.isInteger(selected) ||
      selected < 0 ||
      selected > 3 ||
      block.length < 15 * CAPACITY + n
    )
      throw Error("INVALID_PARAM");
    const w = this.monitor;
    const available = !!(packet.mask & (1 << selected));
    const lost = packet.skipped - this.skipped;
    if (frame < this.next) {
      // 迟到或重叠包不可回拨时钟，也不拿重复样本证明连续恢复。
      this.gap(this.next, 0, `期望 ${this.next}，收到重复或倒序帧 ${frame}`);
      return this.snapshot();
    }
    if (this.next >= 0 && frame !== this.next) {
      this.gap(this.next, frame - this.next, `期望 ${this.next}，实际 ${frame}`);
    } else if (lost > 0 && !this.explicitGap) {
      this.gap(Math.max(0, frame - lost), Math.min(frame, lost), `队列缺失 ${lost} 帧`);
    }
    this.explicitGap = false;
    this.skipped = packet.skipped;
    this.next = frame + n;
    w.update(6, false, frame, "", false, this.next);
    if (selected !== this.selected) {
      if (this.selected >= 0) this.invalidate("输入已切换，请从静音段重新试音");
      this.resetInput(frame, true);
      this.selected = selected;
      w.channel = selected;
      this.noise = null;
    } else if (this.available !== available) {
      this.resetInput(frame, true);
      this.noise = null;
    }
    this.available = available;
    if (!available) this.invalidate("选定输入无数据，请重新选择设备并试音");
    const suspended = this.paused || this.muted || !this.monitoring || !available;
    if (this.suspended !== suspended) this.resetInput(frame);
    this.suspended = suspended;
    if (!this.meters.length) this.meters = Array.from({ length: 6 }, () => new Meter(this.rate));
    const input = selected * 2;
    const readMeter = (plane: number, index: number) => {
      if (index === 2 ? !packet.mask : !available) return undefined;
      for (const c of [plane, plane + 1]) {
        for (let j = 0; j < n; j++) if (!Number.isFinite(block[c * CAPACITY + j])) return undefined;
      }
      const channels = [0, 1].map((c) => this.meters[2 * index + c]!.push(block, (plane + c) * CAPACITY, n));
      const [l, r] = channels;
      const energy = l && r && l.weighted !== null && r.weighted !== null ? l.weighted + r.weighted : null;
      return { channels, lufs: energy ? -0.691 + 10 * Math.log10(energy) : null, ready: energy !== null };
    };
    // 固定测点索引，缺失测点留空；数字零仍是带 silence 标志的有效读数。
    const meters = new Array<NonNullable<ReturnType<typeof readMeter>>>(3);
    [input, 12, 14].forEach((plane, index) => {
      const reading = readMeter(plane, index);
      if (reading) meters[index] = reading;
      else if (index === 2 ? packet.mask : available) {
        this.meters[index * 2] = new Meter(this.rate);
        this.meters[index * 2 + 1] = new Meter(this.rate);
      }
    });
    if (this.confirmed) w.update(2, false, frame, "", !!meters[0] && !suspended, this.next);
    const samples = (p: number) => block.subarray(p * CAPACITY, p * CAPACITY + n);
    if (!suspended && meters[0]) {
      const left = samples(input),
        right = samples(input + 1);
      this.clips[0]!.push(w, frame, left, right);
      for (let i = 0; i < n; i++) {
        const l = left[i]!,
          r = right[i]!;
        this.speechFrame[this.offset] = l;
        this.rightFrame[this.offset++] = r;
        this.runs[0] = Math.abs(l) >= 0.999 ? this.runs[0]! + 1 : 0;
        this.runs[1] = Math.abs(r) >= 0.999 ? this.runs[1]! + 1 : 0;
        if (Math.max(this.runs[0]!, this.runs[1]!) >= 3) this.windowClipped = true;
        if (this.offset === this.speechFrame.length) {
          this.offset = 0;
          this.window(frame + i + 1);
        }
      }
    } else if (!suspended) {
      this.resetInput(frame);
      this.invalidate("输入数据无效，请重新试音");
    }
    if (!suspended && meters[1]) this.clips[1]!.push(w, frame, samples(12), samples(13));
    else if (!meters[1]) {
      this.clips[1] = new ClipDetector(5);
      w.interrupt([5], frame);
    }
    return {
      ...this.snapshot(),
      meters,
      selected,
      mask: packet.mask,
      frame: frame + n,
      skipped: packet.skipped,
      peaks: packet.peaks,
    };
  }
  snapshot() {
    const w = this.monitor;
    // 一包可包含超过 12 个短区间，另送增量，避免重传整段历史。
    const added = w.history.slice(this.sent);
    this.sent = w.history.length;
    return {
      meters: [],
      selected: this.selected,
      mask: 0,
      frame: Math.max(0, this.next),
      skipped: this.skipped,
      peaks: new Float32Array(4),
      progress: this.audition?.length ?? -1,
      result: this.result,
      failure: this.failure,
      alerts: [...w.active.values()],
      recent: w.history.slice(-12),
      added,
      changed: w.drainChanges(),
      historyCount: w.history.length,
      rate: this.rate,
    };
  }
}
export type Reading = ReturnType<Analyzer["push"]>;
