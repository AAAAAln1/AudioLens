import type { Patch } from "../../core/live/parameters";

/** 网页拖动试听所需的最小会话接口，便于独立验证合并、取消与单次撤销。 */
export interface GestureReceipt {
  appliedFrame: string;
  effectiveValues: Patch;
}
export interface GestureTarget {
  readonly params: Patch;
  readonly selected: number;
  getSnapshot(): { epoch: number; revision: number };
  preview(patch: Patch, source?: string): Promise<GestureReceipt>;
  recordGesture(before: Patch, after: Patch, frame: string, source?: string): void;
}
export interface GestureAdjustInfo {
  before: Patch;
  after: Patch;
  start: Patch;
  current: Patch;
}
export type GestureAdjust = (info: GestureAdjustInfo) => Patch | null | Promise<Patch | null>;
export interface GestureOptions {
  source?: string;
  interval?: number;
  adjust?: GestureAdjust;
}
export interface CurveGesture {
  begin(patch: Patch): void;
  preview(patch: Patch): void;
  finish(cancel?: boolean): Promise<boolean>;
}

/**
 * 连续拖动的事务合并器。
 *
 * 预览只改声音、不写撤销栈；在途请求只保留最新目标；取消恢复起始值且不记历史；
 * 松手把整次手势合并为一条撤销记录。外部改动或换通道时中止，不覆盖较新的修改。
 */
export class WebGesture {
  private readonly source: string;
  private readonly interval: number;
  private readonly adjust: GestureAdjust | undefined;
  private running = false;
  private keys: string[] = [];
  private start: Patch = {};
  private startAll: Patch = {};
  private goal: Patch = {};
  private expected: Patch = {};
  private channel = -1;
  private epoch = -1;
  private frame = "0";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | null = null;
  private dirty = false;
  private failure: unknown;
  private failed = false;

  constructor(
    private readonly host: GestureTarget,
    options: GestureOptions = {},
  ) {
    this.source = options.source ?? "拖动";
    this.interval = options.interval ?? 16;
    this.adjust = options.adjust;
  }

  get active() {
    return this.running;
  }

  begin(patch: Patch) {
    const keys = Object.keys(patch);
    if (!keys.length || !keys.every((key) => typeof patch[key] === "number" && Number.isFinite(patch[key])))
      throw Error("INVALID_PARAM");
    if (this.running) throw Error("DEVICE_BUSY");
    this.keys = keys;
    this.channel = this.host.selected;
    this.epoch = this.host.getSnapshot().epoch;
    this.startAll = { ...this.host.params };
    this.start = {};
    this.goal = {};
    this.expected = {};
    for (const key of keys) {
      const start = this.host.params[key] ?? patch[key]!;
      this.start[key] = start;
      this.goal[key] = patch[key]!;
      this.expected[key] = start;
    }
    this.frame = "0";
    this.failure = undefined;
    this.failed = false;
    this.dirty = false;
    this.running = true;
  }

  preview(patch: Patch) {
    if (!this.running) return;
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (!this.keys.includes(key) || typeof value !== "number" || !Number.isFinite(value)) continue;
      if (this.goal[key] !== value) {
        this.goal[key] = value;
        changed = true;
      }
    }
    if (!changed) return;
    this.dirty = true;
    this.schedule();
  }

  private schedule() {
    if (this.timer !== undefined || this.inFlight) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.interval);
  }

  private consistent() {
    return this.keys.every((key) => this.host.params[key] === this.expected[key]);
  }

  private abort(error: unknown) {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.failure = error;
    this.failed = true;
    this.dirty = false;
    this.running = false;
  }

  private async flush() {
    if (!this.running || this.inFlight) return;
    const snap = this.host.getSnapshot();
    if (this.channel !== this.host.selected || this.epoch !== snap.epoch) return this.abort(Error("REVISION_CONFLICT"));
    if (!this.consistent()) return this.abort(Error("REVISION_CONFLICT"));
    const patch: Patch = {};
    for (const key of this.keys) {
      if (this.goal[key] !== this.host.params[key]) patch[key] = this.goal[key]!;
    }
    if (!Object.keys(patch).length) {
      this.dirty = false;
      return;
    }
    this.dirty = false;
    const task = (async () => {
      try {
        const receipt = await this.host.preview(patch, this.source);
        this.frame = receipt.appliedFrame;
        for (const key of Object.keys(patch)) {
          const effective = receipt.effectiveValues[key];
          const actual = effective ?? this.host.params[key] ?? this.goal[key]!;
          this.expected[key] = actual;
          // 回执只对应刚发出的中间值：仅在目标未继续移动时采用限幅后的真实值，保留拖动终值。
          if (this.goal[key] === patch[key] && actual !== patch[key]) this.goal[key] = actual;
        }
      } catch (error) {
        this.abort(error);
      }
    })();
    this.inFlight = task;
    await task;
    this.inFlight = null;
    if (this.running && this.dirty) {
      this.dirty = false;
      this.schedule();
    }
  }

  private async restore() {
    const patch: Patch = {};
    for (const key of this.keys) {
      const start = this.start[key]!;
      if (this.host.params[key] !== start) patch[key] = start;
    }
    if (!Object.keys(patch).length) return;
    const receipt = await this.host.preview(patch, this.source);
    this.frame = receipt.appliedFrame;
    for (const key of Object.keys(patch)) {
      const actual = receipt.effectiveValues[key] ?? this.host.params[key] ?? patch[key]!;
      this.expected[key] = actual;
      this.goal[key] = actual;
    }
  }

  private record(before: Patch, after: Patch) {
    const b: Patch = {},
      a: Patch = {};
    for (const key of Object.keys(after)) {
      const end = after[key]!;
      const start = before[key] ?? this.startAll[key] ?? end;
      if (start === end) continue;
      b[key] = start;
      a[key] = end;
    }
    if (!Object.keys(a).length) return false;
    this.host.recordGesture(b, a, this.frame, this.source);
    return true;
  }

  async finish(cancel = false): Promise<boolean> {
    if (!this.running) {
      if (this.failed && !cancel) {
        this.failed = false;
        throw this.failure;
      }
      this.failed = false;
      return false;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.dirty = false;
    if (this.inFlight) await this.inFlight.catch(() => undefined);
    try {
      if (this.failed) {
        this.failed = false;
        throw this.failure;
      }
      const snap = this.host.getSnapshot();
      if (this.channel !== this.host.selected || this.epoch !== snap.epoch) return false;
      if (!this.consistent()) throw Error("REVISION_CONFLICT");
      if (cancel) {
        await this.restore();
        return false;
      }
      for (let pass = 0; pass < 8; pass++) {
        const patch: Patch = {};
        for (const key of this.keys) {
          if (this.goal[key] !== this.host.params[key]) patch[key] = this.goal[key]!;
        }
        if (!Object.keys(patch).length) break;
        const receipt = await this.host.preview(patch, this.source);
        this.frame = receipt.appliedFrame;
        for (const key of Object.keys(patch)) {
          const actual = receipt.effectiveValues[key] ?? this.host.params[key] ?? this.goal[key]!;
          this.expected[key] = actual;
          if (this.goal[key] === patch[key] && actual !== patch[key]) this.goal[key] = actual;
        }
      }
      const beforeMap: Patch = {},
        afterMap: Patch = {};
      for (const key of this.keys) {
        beforeMap[key] = this.start[key]!;
        afterMap[key] = this.host.params[key]!;
      }
      if (!this.adjust) return this.record(beforeMap, afterMap);
      const adjusted = await this.adjust({
        before: { ...beforeMap },
        after: { ...afterMap },
        start: { ...this.startAll },
        current: { ...this.host.params },
      });
      if (!this.consistent()) {
        this.running = false;
        throw Error("REVISION_CONFLICT");
      }
      if (adjusted === null) {
        await this.restore();
        return false;
      }
      const patch: Patch = {};
      for (const [key, value] of Object.entries(adjusted)) {
        if (typeof value !== "number" || !Number.isFinite(value)) throw Error("INVALID_PARAM");
        if (this.host.params[key] !== value) patch[key] = value;
      }
      if (Object.keys(patch).length) {
        const receipt = await this.host.preview(patch, this.source);
        this.frame = receipt.appliedFrame;
      }
      const finalMap: Patch = {};
      for (const key of new Set([...Object.keys(beforeMap), ...Object.keys(adjusted)])) {
        const end = this.host.params[key] ?? adjusted[key];
        if (end !== undefined) finalMap[key] = end;
      }
      const beforeAll: Patch = {};
      for (const key of Object.keys(finalMap)) {
        beforeAll[key] = this.startAll[key] ?? beforeMap[key] ?? finalMap[key]!;
      }
      return this.record(beforeAll, finalMap);
    } finally {
      this.running = false;
      this.keys = [];
      this.start = {};
      this.startAll = {};
      this.goal = {};
      this.expected = {};
      this.inFlight = null;
    }
  }
}
